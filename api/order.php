<?php
// Upload to: https://pickmatcha.com/api/order.php
// Sends instant Telegram order alert to your chat / @pickmatcha1212
header('Content-Type: application/json');
header('Access-Control-Allow-Origin: https://pickmatcha.com');
header('Access-Control-Allow-Methods: POST, OPTIONS');
header('Access-Control-Allow-Headers: Content-Type');

if ($_SERVER['REQUEST_METHOD'] === 'OPTIONS') { http_response_code(200); exit; }
if ($_SERVER['REQUEST_METHOD'] !== 'POST') {
    http_response_code(405);
    echo json_encode(['ok' => false, 'error' => 'Method not allowed']);
    exit;
}

// 1. Create a bot with @BotFather and paste your token below (or use env var)
$BOT_TOKEN = getenv('TELEGRAM_BOT_TOKEN') ?: 'YOUR_BOT_TOKEN_HERE';
// 2. Your Telegram numeric chat ID (get it from @userinfobot or getUpdates)
//    Note: Bot API requires a numeric chat_id for personal chats (or @channelusername for channels)
$CHAT_ID   = getenv('TELEGRAM_CHAT_ID') ?: 'YOUR_NUMERIC_CHAT_ID_HERE';

$raw = file_get_contents('php://input');
$data = json_decode($raw, true);
if (!$data || empty($data['receipt'])) {
    http_response_code(400);
    echo json_encode(['ok' => false, 'error' => 'Invalid order payload']);
    exit;
}

$text = $data['receipt'];
$url = "https://api.telegram.org/bot{$BOT_TOKEN}/sendMessage";
$payload = [
    'chat_id' => $CHAT_ID,
    'text' => $text,
    'disable_web_page_preview' => true,
];

$ch = curl_init($url);
curl_setopt($ch, CURLOPT_POST, true);
curl_setopt($ch, CURLOPT_POSTFIELDS, http_build_query($payload));
curl_setopt($ch, CURLOPT_RETURNTRANSFER, true);
curl_setopt($ch, CURLOPT_TIMEOUT, 10);
$result = curl_exec($ch);
$httpCode = curl_getinfo($ch, CURLINFO_HTTP_CODE);
curl_close($ch);

http_response_code($httpCode === 200 ? 200 : 502);
echo $result ?: json_encode(['ok' => false, 'error' => 'Telegram request failed']);
