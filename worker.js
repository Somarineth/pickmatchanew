const ORDERS_KEY = 'pm_orders_list';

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
    deliveryFee: Number(data.deliveryFee || 0),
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
        const resp = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            chat_id: chatId,
            text: data.receipt,
            disable_web_page_preview: true,
          }),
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

    // 3) Static files (index.html, admin.html, images/)
    return env.ASSETS.fetch(request);
  },
};
