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

    // 2.6) Resolve short Google Maps links to lat/lng for auto delivery fee calculation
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
      const allowed = host === 'maps.app.goo.gl' || host === 'goo.gl' || host.endsWith('.google.com') || host === 'google.com';
      if (!allowed) {
        return Response.json({ ok: false, error: 'Only Google Maps links allowed' }, { status: 400, headers: corsHeaders('GET, OPTIONS') });
      }
      try {
        const res = await fetch(target, { redirect: 'follow', headers: { 'User-Agent': 'Mozilla/5.0' } });
        const finalUrl = res.url || target;
        const body = finalUrl.includes('@') || finalUrl.includes('!3d') ? '' : await res.text().catch(() => '');
        const haystack = finalUrl + ' ' + body.slice(0, 20000);
        const m1 = haystack.match(/@(-?\d+\.\d+),(-?\d+\.\d+)/);
        const m2 = haystack.match(/!3d(-?\d+\.\d+)!4d(-?\d+\.\d+)/);
        const m3 = haystack.match(/[?&](?:q|ll|destination)=(-?\d+\.\d+)(?:,|%2C)(-?\d+\.\d+)/i);
        const m = m2 || m1 || m3;
        if (!m) {
          return Response.json({ ok: false, error: 'Could not extract coordinates', finalUrl }, { status: 404, headers: corsHeaders('GET, OPTIONS') });
        }
        return Response.json({ ok: true, lat: Number(m[1]), lng: Number(m[2]), finalUrl }, { headers: corsHeaders('GET, OPTIONS') });
      } catch (err) {
        return Response.json({ ok: false, error: String(err?.message || err) }, { status: 502, headers: corsHeaders('GET, OPTIONS') });
      }
    }

    // 2.7) Geocode typed Siem Reap addresses via OpenStreetMap Nominatim
    if (path === '/api/geocode') {
      if (request.method === 'OPTIONS') {
        return new Response(null, { status: 204, headers: corsHeaders('GET, OPTIONS') });
      }
      const rawQ = (url.searchParams.get('q') || '').trim();
      if (rawQ.length < 3) {
        return Response.json({ ok: false, error: 'Address too short' }, { status: 400, headers: corsHeaders('GET, OPTIONS') });
      }
      const query = /siem reap|cambodia/i.test(rawQ) ? rawQ : `${rawQ}, Siem Reap, Cambodia`;
      try {
        const nomUrl = 'https://nominatim.openstreetmap.org/search?format=json&limit=1&countrycodes=kh&q=' + encodeURIComponent(query);
        const res = await fetch(nomUrl, {
          headers: { 'User-Agent': 'PICK-MATCHA-MiniApp/1.0 (https://pickmatchanew.pickmatcha.workers.dev)' },
        });
        const items = await res.json().catch(() => []);
        if (!Array.isArray(items) || !items.length) {
          return Response.json({ ok: false, error: 'Address not found' }, { status: 404, headers: corsHeaders('GET, OPTIONS') });
        }
        return Response.json({
          ok: true,
          lat: Number(items[0].lat),
          lng: Number(items[0].lon),
          displayName: items[0].display_name || rawQ,
        }, { headers: corsHeaders('GET, OPTIONS') });
      } catch (err) {
        return Response.json({ ok: false, error: String(err?.message || err) }, { status: 502, headers: corsHeaders('GET, OPTIONS') });
      }
    }

    // 3) Static files (index.html, admin.html, images/)
    return env.ASSETS.fetch(request);
  },
};