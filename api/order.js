// Serverless Telegram Bot Alert Handler (Vercel / Netlify / Cloudflare)
// Set environment variables: TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID
export default async function handler(req, res) {
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ ok: false, error: 'Method not allowed' });

  const botToken = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID; // numeric chat ID for @pickmatcha1212
  if (!botToken || !chatId) {
    return res.status(500).json({ ok: false, error: 'Missing TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID' });
  }

  const { receipt } = req.body || {};
  if (!receipt) return res.status(400).json({ ok: false, error: 'Missing order receipt' });

  const resp = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      chat_id: chatId,
      text: receipt,
      disable_web_page_preview: true,
    }),
  });
  const data = await resp.json();
  return res.status(resp.ok ? 200 : 502).json(data);
}
