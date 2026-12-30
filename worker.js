export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === '/api/order') {
      if (request.method === 'OPTIONS') {
        return new Response(null, {
          status: 204,
          headers: {
            'Access-Control-Allow-Origin': '*',
            'Access-Control-Allow-Methods': 'POST, OPTIONS',
            'Access-Control-Allow-Headers': 'Content-Type',
          },
        });
      }

      if (request.method !== 'POST') {
        return Response.json({ ok: false, error: 'Method not allowed' }, { status: 405 });
      }

      const botToken = env.TELEGRAM_BOT_TOKEN;
      const chatId = env.TELEGRAM_CHAT_ID;
      if (!botToken || !chatId) {
        return Response.json(
          { ok: false, error: 'Missing TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID' },
          { status: 500 }
        );
      }

      let data = {};
      try {
        data = await request.json();
      } catch {
        return Response.json({ ok: false, error: 'Invalid JSON body' }, { status: 400 });
      }

      if (!data.receipt) {
        return Response.json({ ok: false, error: 'Missing order receipt' }, { status: 400 });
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
        return Response.json(result, { status: resp.ok ? 200 : 502 });
      } catch (err) {
        return Response.json(
          { ok: false, error: String(err?.message || err) },
          { status: 502 }
        );
      }
    }

    return env.ASSETS.fetch(request);
  },
};
