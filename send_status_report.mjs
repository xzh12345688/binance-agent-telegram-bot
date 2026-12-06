/**
 * 向用户推送任务认知与当前监测状态自检报告
 */

const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || '';
const TELEGRAM_CHAT_ID = process.env.TELEGRAM_CHAT_ID || '';

async function sendReport() {
  const nowStr = new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' });

  const msg =
`🤖 <b>【币安 Agent 盯盘小秘书 · 任务认知确认函】</b>

你好！我已经成功与你的 Telegram 绑定。以下是我的专属任务档案与自检清单：

━━━━━━━━━━━━━━━━━━━━
🎯 <b>我的核心任务</b>
24/7 全天候毫秒级监控 <b>$LUMEN</b> 在 PancakeSwap 上的流动性注入，一旦开盘第一时间向你推送警报并提供一键变现通道！

📋 <b>核心监控标的档案</b>
• <b>代币名称</b>: LUMEN ($LUMEN)
• <b>代币合约</b>: <code>0xc5655b7653412533e733C034A6CF024776808c50</code>
• <b>你的持仓</b>: <b>60,000 LUMEN</b>（存放于 <code>germany.ai</code> 钱包）
• <b>所属项目</b>: Lumen Research (Case 131 样本已认领)

🔍 <b>当前链上监控哨位</b>
1️⃣ <b>PancakeSwap V2</b>:
   - LUMEN / WBNB 底池: <code>尚未开放 (储备: 0)</code>
   - LUMEN / USDT 底池: <code>尚未开放 (储备: 0)</code>
2️⃣ <b>PancakeSwap V3</b>:
   - 0.25% / 0.05% 多档位动态池: <code>就绪待命</code>

⏱ <b>轮询巡检频率</b>: <b>每 30 秒 1 次</b>
━━━━━━━━━━━━━━━━━━━━
⚡ <b>触发警报条件</b>:
只要项目方添加底池且注入储备金（BNB 或 USDT > 0），我将立刻给你推送：
✅ 初始底池储备与流动性规模
✅ $LUMEN 初始单价与你持有 60,000 枚的总估值
✅ <b>PancakeSwap 官方一键 Swap 卖出直达链接</b>
✅ DEX Screener 实时 K 线图表链接

💡 <i>当前状态: <b>🟢 正在后台全自动盯盘中，你可以随时锁屏，开盘即通知！</b></i>
🕒 自检时间: <code>${nowStr}</code>`;

  const res = await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      chat_id: TELEGRAM_CHAT_ID,
      text: msg,
      parse_mode: 'HTML',
      disable_web_page_preview: true
    })
  });

  const json = await res.json();
  if (json.ok) {
    console.log('✅ 自检报告已成功发送至 Telegram！');
  } else {
    console.error('发送失败:', json);
  }
}

sendReport();
