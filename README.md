# PICK MATCHA Telegram Mini App (`pickmatcha.com`) — Netlify Ready

## Deploy to Netlify + Auto Telegram Alerts (`@pickmatcha1212`)

1. **Create Bot & Get Token**
   - Telegram → `@BotFather` → `/newbot` → copy your **HTTP API Token**.
   - Open your new bot and press **Start**.
   - Telegram → `@userinfobot` → copy your numeric **`Id`**.

2. **Deploy Folder to Netlify**
   - Unzip this package and upload/connect the folder in Netlify (includes `index.html`, `images/`, `netlify/functions/order.js`, and `netlify.toml`).
   - *Note:* Drag-and-drop deploys static files only—to run `netlify/functions/order.js`, connect this folder via **GitHub / Netlify CLI (`netlify deploy --prod`)** so Netlify builds the serverless function automatically.

3. **Add Environment Variables in Netlify**
   - Site configuration → **Environment variables** → Add:
     - `TELEGRAM_BOT_TOKEN` = your `@BotFather` token
     - `TELEGRAM_CHAT_ID` = your numeric Telegram ID
   - Click **Trigger deploy** (redeploy) after adding the variables.

4. **Connect Webhook in Mini App**
   - Open `https://pickmatcha.com` → tap **⚙️ Settings** → paste:
     `https://pickmatcha.com/api/order`
   - Tap **Save Alert Settings**.
   - Test with 1 order — your bot sends the order receipt straight to Telegram automatically!

5. **Set Telegram Bot Menu Button**
   - `@BotFather` → `/mybots` → your bot → **Bot Settings** → **Menu Button** → set URL to `https://pickmatcha.com`.
