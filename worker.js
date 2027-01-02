const ORDERS_KEY = 'pm_orders_list';
const PICKUP_MAPS_URL = 'https://maps.app.goo.gl/wq3qCanqiidvb8AP9';

function corsHeaders(methods = 'GET, POST, PATCH, DELETE, OPTIONS') {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': methods,
    'Access-Control-Allow-Headers': 'Content-Type, X-Admin-Pin',
  };
}

function checkPin(request, env) {
  const expected = env.ADMIN_PIN || '1212';
  const provided = request.headers.get('X-Admin-Pin') || '';
  return provided === expected;
}

async function loadOrders(env) {
  if (!env.ORDERS_KV) return [];
  const raw = await env.ORDERS_KV.get(ORDERS_KEY);
  if (!raw) return [];
  try { return JSON.parse(raw); } catch { return []; }
}

async function saveOrders(env, orders) {
  if (!env.ORDERS_KV) return false;
  await env.ORDERS_KV.put(ORDERS_KEY, JSON.stringify(orders.slice(0, 500)));
  return true;
}

function normalizeOrder(data) {
  const id = data.id || ('PM-' + Date.now().toString().slice(-6));
  const items = Array.isArray(data.items) ? data.items.map((it) => {
    const addonsList = Array.isArray(it.addons)
      ? it.addons
      : (Array.isArray(it.toppings) ? it.toppings : []);
    const addonsText = addonsList.length
      ? addonsList.map((a) => `+ ${a}`).join(', ')
      : '';
    const noteText = it.note ? `Note: ${it.note}` : '';
    return {
      name: it.name || 'Drink',
      qty: Number(it.qty || 1),
      size: it.size || '12 oz (Standard)',
      addons: addonsList,
      details: it.details || [it.sweetness, it.ice, it.milk, addonsText, noteText].filter(Boolean).join(' • '),
      total: Number(it.total ?? (Number(it.unitPrice || it.price || 0) * Number(it.qty || 1))),
    };
  }) : [];
  const total = Number(data.total ?? items.reduce((s, i) => s + Number(i.total || 0), 0));
  return {
    id,
    createdAt: data.createdAt || new Date().toISOString(),
    status: data.status || 'New',
    customer: {
      name: data.customer?.name || data.name || 'Guest',
      phone: data.customer?.phone || data.phone || '',
      address: data.customer?.address || data.address || '',
    },
    fulfillmentLabel: data.fulfillmentLabel || (data.fulfillment === 'delivery' ? 'Delivery' : `Pickup${data.pickupTime ? ' • ' + data.pickupTime : ''}`),
    payment: data.payment || 'ABA KHQR',
    paid: typeof data.paid === 'boolean' ? data.paid : /paid/i.test(String(data.payment || '')),
    deliveryFee: Number(data.deliveryFee ?? data.delivery ?? 0),
    deliveryFeeKhr: Number(data.deliveryFeeKhr ?? data.deliveryKhr ?? 0),
    distanceKm: data.distanceKm != null && data.distanceKm !== '' ? Number(data.distanceKm) : null,
    items,
    total,
    note: data.note || '',
    receipt: data.receipt || '',
  };
}

async function appendToGoogleSheet(env, order) {
  const sheetUrl = (env.GOOGLE_SHEET_URL || '').trim();
  if (!sheetUrl || !sheetUrl.startsWith('https://')) {
    return { ok: false, skipped: true, reason: 'GOOGLE_SHEET_URL not set' };
  }
  const itemsText = (order.items || []).map((i) => {
    const extra = i.details ? ` (${i.details})` : '';
    return `${i.qty}x ${i.name}${extra}`;
  }).join('; ');
  const resp = await fetch(sheetUrl, {
    method: 'POST',
    redirect: 'follow',
    headers: { 'Content-Type': 'text/plain;charset=utf-8' },
    body: JSON.stringify({
      id: order.id,
      date: order.createdAt,
      customer: order.customer?.name || 'Guest',
      phone: order.customer?.phone || '',
      fulfillment: order.fulfillmentLabel || 'Pickup',
      items: itemsText,
      totalUsd: Number(order.total || 0).toFixed(2),
      totalKhr: Math.round((Number(order.total || 0) * 4100) / 100) * 100,
      payment: order.payment || 'ABA KHQR',
      status: order.status || 'New',
      note: order.note || '',
    }),
  });
  return { ok: resp.ok, status: resp.status };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;

    // 1) Mini App checkout: saves to ORDERS_KV + Google Sheets + sends Telegram alert
    if (path === '/api/order') {
      if (request.method === 'OPTIONS') {
        return new Response(null, { status: 204, headers: corsHeaders('POST, OPTIONS') });
      }
      if (request.method !== 'POST') {
        return Response.json({ ok: false, error: 'Method not allowed' }, { status: 405, headers: corsHeaders() });
      }

      let data = {};
      try { data = await request.json(); } catch {
        return Response.json({ ok: false, error: 'Invalid JSON body' }, { status: 400, headers: corsHeaders() });
      }
      if (!data.receipt) {
        return Response.json({ ok: false, error: 'Missing order receipt' }, { status: 400, headers: corsHeaders() });
      }

      const clean = normalizeOrder(data);
      const diagnostics = {
        savedToKv: false,
        kvError: null,
        sheetOk: false,
        sheetStatus: null,
        sheetError: null,
      };

      // Save to Cloudflare KV (for /admin POS)
      if (env.ORDERS_KV) {
        try {
          const orders = await loadOrders(env);
          const idx = orders.findIndex((o) => o.id === clean.id);
          if (idx >= 0) orders[idx] = clean; else orders.unshift(clean);
          await saveOrders(env, orders);
          diagnostics.savedToKv = true;
        } catch (err) {
          diagnostics.kvError = String(err?.message || err);
        }
      } else {
        diagnostics.kvError = 'ORDERS_KV binding missing';
      }

      // Append row to Google Sheets (when GOOGLE_SHEET_URL is set)
      try {
        const sheetRes = await appendToGoogleSheet(env, clean);
        diagnostics.sheetOk = Boolean(sheetRes.ok);
        diagnostics.sheetStatus = sheetRes.status ?? null;
        if (!sheetRes.ok && sheetRes.reason) diagnostics.sheetError = sheetRes.reason;
      } catch (err) {
        diagnostics.sheetError = String(err?.message || err);
      }

      // Send instant Telegram alert (to your chat or Group/Channel ID)
      const botToken = env.TELEGRAM_BOT_TOKEN;
      const chatId = env.TELEGRAM_CHAT_ID;
      if (!botToken || !chatId) {
        return Response.json(
          { ok: false, error: 'Missing TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID', diagnostics },
          { status: 500, headers: corsHeaders() }
        );
      }

      try {
        const tgPayload = {
          chat_id: chatId,
          text: data.receipt,
          disable_web_page_preview: true,
        };
        if (!/delivery/i.test(clean.fulfillmentLabel || '')) {
          tgPayload.reply_markup = {
            inline_keyboard: [[
              { text: '📍 Open Pickup Location', url: PICKUP_MAPS_URL },
            ]],
          };
        }
        const resp = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(tgPayload),
        });
        const result = await resp.json();
        return Response.json(
          { ...result, diagnostics },
          { status: resp.ok ? 200 : 502, headers: corsHeaders() }
        );
      } catch (err) {
        return Response.json(
          { ok: false, error: String(err?.message || err), diagnostics },
          { status: 502, headers: corsHeaders() }
        );
      }
    }

    // 2) Order Management POS API (/api/orders & /api/orders/:id)
    if (path === '/api/orders' || path.startsWith('/api/orders/')) {
      if (request.method === 'OPTIONS') {
        return new Response(null, { status: 204, headers: corsHeaders() });
      }
      if (!checkPin(request, env)) {
        return Response.json({ ok: false, error: 'Invalid Admin PIN' }, { status: 401, headers: corsHeaders() });
      }

      const orders = await loadOrders(env);

      if (path === '/api/orders' && request.method === 'GET') {
        return Response.json({ ok: true, storage: env.ORDERS_KV ? 'kv' : 'none', orders }, { headers: corsHeaders() });
      }

      if (path === '/api/orders' && request.method === 'POST') {
        const body = await request.json().catch(() => ({}));
        const clean = normalizeOrder(body);
        orders.unshift(clean);
        await saveOrders(env, orders);
        try { await appendToGoogleSheet(env, clean); } catch {}
        return Response.json({ ok: true, order: clean }, { status: 201, headers: corsHeaders() });
      }

      const id = decodeURIComponent(path.replace('/api/orders/', ''));
      const idx = orders.findIndex((o) => o.id === id);

      if (request.method === 'PATCH' && idx >= 0) {
        const patch = await request.json().catch(() => ({}));
        orders[idx] = Object.assign({}, orders[idx], patch);
        await saveOrders(env, orders);
        return Response.json({ ok: true, order: orders[idx] }, { headers: corsHeaders() });
      }

      if (request.method === 'DELETE' && idx >= 0) {
        orders.splice(idx, 1);
        await saveOrders(env, orders);
        return Response.json({ ok: true }, { headers: corsHeaders() });
      }

      return Response.json({ ok: false, error: 'Order not found' }, { status: 404, headers: corsHeaders() });
    }

    // 2.5) Telegram Bot webhook (/api/telegram-webhook) for /location, /start, /menu
    if (path === '/api/telegram-webhook' && request.method === 'POST') {
      const botToken = env.TELEGRAM_BOT_TOKEN;
      if (!botToken) {
        return Response.json({ ok: true, skipped: 'Missing TELEGRAM_BOT_TOKEN' });
      }
      const update = await request.json().catch(() => ({}));
      const msg = update.message || update.edited_message;
      const incomingChatId = msg?.chat?.id;
      const rawText = String(msg?.text || '').trim();
      const cmd = rawText.split(/\s+/)[0].split('@')[0].toLowerCase();

      if (incomingChatId && (cmd === '/location' || cmd === '/map')) {
        await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            chat_id: incomingChatId,
            text: 'PICK MATCHA Pickup Location\nទីតាំងមកយក PICK MATCHA\n\nTap below to open directions on Google Maps:',
            disable_web_page_preview: false,
            reply_markup: {
              inline_keyboard: [[
                { text: '📍 Open Google Maps', url: PICKUP_MAPS_URL },
              ]],
            },
          }),
        }).catch(() => {});
      } else if (incomingChatId && (cmd === '/start' || cmd === '/menu' || cmd === '/order')) {
        const appUrl = url.origin;
        await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            chat_id: incomingChatId,
            text: 'Welcome to PICK MATCHA!\nFreshly whisked matcha & craft Phin coffee.\n\nTap below to order or view our pickup location:',
            disable_web_page_preview: true,
            reply_markup: {
              inline_keyboard: [
                [{ text: '🍵 Order Now', web_app: { url: appUrl } }],
                [{ text: '📍 Pickup Location', url: PICKUP_MAPS_URL }],
              ],
            },
          }),
        }).catch(() => {});
      }
      return Response.json({ ok: true });
    }

    // Built-in Siem Reap landmarks for instant fallback geocoding
    const SIEM_REAP_LANDMARKS = [
      { keys: ['pub street', 'street 08', 'st 08', 'st. 08', 'ផាប់ស្រ្ទីត', 'ផាប់ស្ទ្រីត'], lat: 13.3547, lng: 103.8548, name: 'Pub Street, Siem Reap' },
      { keys: ['night market', 'angkor night market', 'ផ្សាររាត្រី'], lat: 13.3540, lng: 103.8515, name: 'Angkor Night Market, Siem Reap' },
      { keys: ['old market', 'psar chas', 'phsar chas', 'ផ្សារចាស់'], lat: 13.3541, lng: 103.8555, name: 'Old Market (Psar Chas), Siem Reap' },
      { keys: ['kandal village', 'kandal'], lat: 13.3585, lng: 103.8543, name: 'Kandal Village, Siem Reap' },
      { keys: ['wat bo', 'វត្តបូព៌'], lat: 13.3612, lng: 103.8608, name: 'Wat Bo, Siem Reap' },
      { keys: ['wat damnak', 'វត្តដំណាក់'], lat: 13.3536, lng: 103.8604, name: 'Wat Damnak, Siem Reap' },
      { keys: ['taphul', 'តាភុល'], lat: 13.3638, lng: 103.8495, name: 'Taphul, Siem Reap' },
      { keys: ['sok san', 'សុខសាន'], lat: 13.3563, lng: 103.8498, name: 'Sok San Road, Siem Reap' },
      { keys: ['royal residence', 'royal garden', 'ព្រះរាជដំណាក់'], lat: 13.3627, lng: 103.8588, name: 'Royal Residence, Siem Reap' },
      { keys: ['heritage walk', 'ហេរីធីក'], lat: 13.3628, lng: 103.8556, name: 'Heritage Walk, Siem Reap' },
      { keys: ['lucky mall', 'ឡាក់គីម៉ល'], lat: 13.3636, lng: 103.8554, name: 'Lucky Mall, Siem Reap' },
      { keys: ['art center', 'art centre'], lat: 13.3530, lng: 103.8576, name: 'Siem Reap Art Center' },
      { keys: ['sala kamreuk', 'សាលាកំរើក'], lat: 13.3529, lng: 103.8732, name: 'Sala Kamreuk, Siem Reap' },
      { keys: ['svay dangkum', 'ស្វាយដង្គំ'], lat: 13.3596, lng: 103.8442, name: 'Svay Dangkum, Siem Reap' },
      { keys: ['sla kram', 'ស្លក្រាម'], lat: 13.3688, lng: 103.8725, name: 'Sla Kram, Siem Reap' },
      { keys: ['road 6', 'national road 6', 'nr6', 'ផ្លូវជាតិលេខ៦', 'ផ្លូវជាតិលេខ6'], lat: 13.3676, lng: 103.8630, name: 'National Road 6, Siem Reap' },
      { keys: ['makro', 'ម៉ាក្រូ'], lat: 13.3471, lng: 103.9037, name: 'Makro Siem Reap' },
      { keys: ['phare', 'phare circus'], lat: 13.3490, lng: 103.8350, name: 'Phare Circus, Siem Reap' },
      { keys: ['angkor wat', 'អង្គរវត្ត'], lat: 13.4125, lng: 103.8670, name: 'Angkor Wat' },
      { keys: ['build bright', 'bbu'], lat: 13.3689, lng: 103.8529, name: 'Build Bright University, Siem Reap' },
      { keys: ['samaki market', 'psar samaki', 'ផ្សារសាមគ្គី'], lat: 13.3675, lng: 103.8548, name: 'Samaki Market, Siem Reap' },
      { keys: ['psar leu', 'phsar leu', 'ផ្សារលើ'], lat: 13.3646, lng: 103.8794, name: 'Psar Leu Market, Siem Reap' },
      { keys: ['chreav', 'ជ្រាវ'], lat: 13.3292, lng: 103.8842, name: 'Chreav, Siem Reap' },
    ];

    function matchLandmark(q) {
      const low = String(q || '').toLowerCase();
      for (const lm of SIEM_REAP_LANDMARKS) {
        if (lm.keys.some((k) => low.includes(k))) {
          return { ok: true, lat: lm.lat, lng: lm.lng, displayName: lm.name, source: 'landmark' };
        }
      }
      return null;
    }

    function extractCoordsFromText(haystack) {
      if (!haystack) return null;
      // Decode URL-encoded sequences gently for matching (e.g. %2C, %21, %40)
      let decoded = haystack;
      try { decoded = haystack.replace(/%2C/gi, ',').replace(/%21/g, '!').replace(/%40/g, '@').replace(/%3D/gi, '='); } catch {}
      const sources = [haystack, decoded];

      const validLatLng = (lat, lng) =>
        Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180;

      // Patterns in (lat, lng) order
      const latLngPatterns = [
        /!3d(-?\d+\.\d+)!4d(-?\d+\.\d+)/,
        /@(-?\d+\.\d+),(-?\d+\.\d+)/,
        /[?&](?:q|query|ll|sll|destination|daddr|center|loc)=(-?\d+\.\d+)(?:,|%2C|\s+)(-?\d+\.\d+)/i,
        /center=(-?\d+\.\d+)(?:,|%2C)(-?\d+\.\d+)/i,
        /markers=[^&"']*(?:%7C|\|)?(-?\d+\.\d+)(?:,|%2C)(-?\d+\.\d+)/i,
        /"(?:lat|latitude)"\s*:\s*(-?\d+\.\d+)\s*,\s*"(?:lng|lon|longitude)"\s*:\s*(-?\d+\.\d+)/i,
        /\[(-?\d{1,2}\.\d{4,}),\s*(10\d\.\d{4,})\]/,
        /\b(1[0-4]\.\d{4,})\s*,\s*(10[2-7]\.\d{4,})\b/,
      ];
      // Reversed (lng, lat) order used in Google Maps pb= / !2dLNG!3dLAT
      const lngLatPatterns = [
        /!2d(10[2-7]\.\d{4,})!3d(1[0-4]\.\d{4,})/,
        /!1d(10[2-7]\.\d{4,})!2d(1[0-4]\.\d{4,})/,
      ];

      for (const s of sources) {
        for (const re of latLngPatterns) {
          const m = s.match(re);
          if (m) {
            const lat = Number(m[1]), lng = Number(m[2]);
            if (validLatLng(lat, lng)) return { lat, lng };
          }
        }
        for (const re of lngLatPatterns) {
          const m = s.match(re);
          if (m) {
            const lng = Number(m[1]), lat = Number(m[2]);
            if (validLatLng(lat, lng)) return { lat, lng };
          }
        }
      }
      return null;
    }

    function extractPlaceQueryFromUrl(u) {
      if (!u) return '';
      const patterns = [
        /\/maps\/place\/([^/@?&#]+)/i,
        /\/maps\/search\/([^/@?&#]+)/i,
        /[?&](?:q|query|destination|daddr)=([^&#]+)/i,
      ];
      for (const re of patterns) {
        const m = u.match(re);
        if (m) {
          const val = decodeURIComponent(m[1].replace(/\+/g, ' ')).trim();
          if (val && val.length >= 3 && !/^-?\d+\.\d+,-?\d+\.\d+$/.test(val)) return val;
        }
      }
      return '';
    }

    async function geocodePlace(rawQ) {
      const lm = matchLandmark(rawQ);
      if (lm) return lm;

      const query = /siem reap|cambodia/i.test(rawQ) ? rawQ : `${rawQ}, Siem Reap, Cambodia`;
      // 1) Photon by Komoot (fast, Cloudflare-friendly, lat/lon biased to PICK MATCHA)
      try {
        const photonUrl = `https://photon.komoot.io/api/?limit=1&lat=13.3657567&lon=103.8829083&q=${encodeURIComponent(query)}`;
        const pRes = await fetch(photonUrl, { headers: { 'User-Agent': 'PICK-MATCHA-MiniApp/1.0' } });
        if (pRes.ok) {
          const pData = await pRes.json().catch(() => null);
          const feat = pData?.features?.[0];
          const coords = feat?.geometry?.coordinates;
          if (Array.isArray(coords) && coords.length >= 2) {
            return {
              ok: true,
              lat: Number(coords[1]),
              lng: Number(coords[0]),
              displayName: feat.properties?.name || rawQ,
              source: 'photon',
            };
          }
        }
      } catch {}

      // 2) OpenStreetMap Nominatim fallback
      try {
        const nomUrl = 'https://nominatim.openstreetmap.org/search?format=json&limit=1&countrycodes=kh&q=' + encodeURIComponent(query);
        const res = await fetch(nomUrl, {
          headers: { 'User-Agent': 'PICK-MATCHA-MiniApp/1.0 (https://pickmatchanew.pickmatcha.workers.dev)' },
        });
        if (res.ok) {
          const items = await res.json().catch(() => []);
          if (Array.isArray(items) && items.length) {
            return {
              ok: true,
              lat: Number(items[0].lat),
              lng: Number(items[0].lon),
              displayName: items[0].display_name || rawQ,
              source: 'nominatim',
            };
          }
        }
      } catch {}

      return null;
    }

    // 2.6) Resolve short or full Google Maps links to lat/lng
    if (path === '/api/resolve-map') {
      if (request.method === 'OPTIONS') {
        return new Response(null, { status: 204, headers: corsHeaders('GET, OPTIONS') });
      }
      const target = (url.searchParams.get('url') || '').trim();
      let parsed;
      try { parsed = new URL(target); } catch {
        return Response.json({ ok: false, error: 'Invalid URL' }, { status: 400, headers: corsHeaders('GET, OPTIONS') });
      }
      const host = parsed.hostname.toLowerCase();
      const allowed =
        host === 'maps.app.goo.gl' ||
        host === 'goo.gl' ||
        host === 'g.co' ||
        host === 'share.google' ||
        host === 'maps.apple.com' ||
        host === 'openstreetmap.org' ||
        host.endsWith('.openstreetmap.org') ||
        host.includes('google.com');
      if (!allowed) {
        return Response.json({ ok: false, error: 'Only Google Maps links allowed' }, { status: 400, headers: corsHeaders('GET, OPTIONS') });
      }
      const direct = extractCoordsFromText(target);
      if (direct) {
        return Response.json({ ok: true, lat: direct.lat, lng: direct.lng, finalUrl: target }, { headers: corsHeaders('GET, OPTIONS') });
      }
      try {
        // Non-mobile User-Agents get a clean HTTP 302 redirect from maps.app.goo.gl instead of an Android App-Link HTML page
        const uaList = [
          'curl/8.4.0',
          'facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)',
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
        ];
        let bestFinalUrl = target;
        let lastStatus = 0;

        for (const ua of uaList) {
          let curUrl = target;
          let lastBody = '';
          for (let hop = 0; hop < 6; hop++) {
            const res = await fetch(curUrl, {
              redirect: 'manual',
              headers: { 'User-Agent': ua, 'Accept': 'text/html,application/xhtml+xml,*/*;q=0.8' },
            });
            lastStatus = res.status;
            const loc = res.headers.get('location');
            if (loc) {
              curUrl = new URL(loc, curUrl).toString();
              bestFinalUrl = curUrl;
              const cLoc = extractCoordsFromText(curUrl);
              if (cLoc) {
                return Response.json({ ok: true, lat: cLoc.lat, lng: cLoc.lng, finalUrl: curUrl }, { headers: corsHeaders('GET, OPTIONS') });
              }
              continue;
            }
            lastBody = (await res.text().catch(() => '')).slice(0, 150000);
            // Check meta refresh or canonical link for embedded Google Maps target URL
            const metaMatch = lastBody.match(/http-equiv=["']?refresh["']?[^>]*content=["']?[^"'>]*url=([^"'>\s]+)/i);
            const canonMatch = lastBody.match(/<link[^>]*rel=["']?canonical["']?[^>]*href=["']([^"']+)/i);
            const nextEmbedded = (metaMatch && metaMatch[1]) || (canonMatch && canonMatch[1]) || '';
            if (nextEmbedded && nextEmbedded !== curUrl && /^https?:\/\//i.test(nextEmbedded)) {
              const cleanNext = nextEmbedded.replace(/&amp;/g, '&');
              const cEmb = extractCoordsFromText(cleanNext);
              if (cEmb) {
                return Response.json({ ok: true, lat: cEmb.lat, lng: cEmb.lng, finalUrl: cleanNext }, { headers: corsHeaders('GET, OPTIONS') });
              }
              if (/google\.com|goo\.gl/i.test(cleanNext)) {
                curUrl = cleanNext;
                bestFinalUrl = curUrl;
                continue;
              }
            }
            break;
          }
          bestFinalUrl = curUrl;
          const found = extractCoordsFromText(curUrl + ' ' + lastBody);
          if (found) {
            return Response.json({ ok: true, lat: found.lat, lng: found.lng, finalUrl: curUrl }, { headers: corsHeaders('GET, OPTIONS') });
          }
          const placeName = extractPlaceQueryFromUrl(curUrl) || extractPlaceQueryFromUrl(target);
          if (placeName) {
            const geo = await geocodePlace(placeName);
            if (geo) {
              return Response.json({ ...geo, finalUrl: curUrl }, { headers: corsHeaders('GET, OPTIONS') });
            }
          }
        }
        return Response.json({ ok: false, error: 'Could not extract coordinates', status: lastStatus, finalUrl: bestFinalUrl }, { status: 404, headers: corsHeaders('GET, OPTIONS') });
      } catch (err) {
        return Response.json({ ok: false, error: String(err?.message || err) }, { status: 502, headers: corsHeaders('GET, OPTIONS') });
      }
    }

    // 2.7) Geocode typed Siem Reap addresses (landmarks + Photon + Nominatim)
    if (path === '/api/geocode') {
      if (request.method === 'OPTIONS') {
        return new Response(null, { status: 204, headers: corsHeaders('GET, OPTIONS') });
      }
      const rawQ = (url.searchParams.get('q') || '').trim();
      if (rawQ.length < 3) {
        return Response.json({ ok: false, error: 'Address too short' }, { status: 400, headers: corsHeaders('GET, OPTIONS') });
      }
      const result = await geocodePlace(rawQ);
      if (!result) {
        return Response.json({ ok: false, error: 'Address not found' }, { status: 404, headers: corsHeaders('GET, OPTIONS') });
      }
      return Response.json(result, { headers: corsHeaders('GET, OPTIONS') });
    }

    // 3) Static files (index.html, admin.html, images/)
    return env.ASSETS.fetch(request);
  },
};