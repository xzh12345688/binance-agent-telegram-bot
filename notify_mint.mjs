const token = process.env.TELEGRAM_BOT_TOKEN || '';
const chat = process.env.TELEGRAM_CHAT_ID || '';
const text = `🎉 <b>【Contextgraph 节点铸造成功】</b>\n\n` +
  `📦 <b>资产名称</b>: Contextgraph Nodes (NODE)\n` +
  `🆔 <b>Token ID</b>: <b>#5365</b> (Graph 14)\n` +
  `💰 <b>铸造成本</b>: <b>0 BNB 免费</b>\n` +
  `🎁 <b>预期收益</b>: <b>60,000 $CTX 代币</b>\n` +
  `🕒 <b>封存时间</b>: 明日 17:00 (UTC+8)\n` +
  `🔗 <a href="https://bscscan.com/tx/0xf1037535d2cf05fe1c5f93993e3df737a83af6268de66ac6528915a70e207055">在 BscScan 查看交易凭单</a>`;

fetch('https://api.telegram.org/bot' + token + '/sendMessage', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ chat_id: chat, text, parse_mode: 'HTML', disable_web_page_preview: true })
}).then(r => r.json()).then(d => console.log('Telegram notified:', d.ok));
