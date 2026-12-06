/**
 * 测试 Telegram Bot 推送连通性
 */

const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || '';

async function test() {
  console.log('正在检测 Telegram 用户对话...');
  const res = await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/getUpdates`);
  const data = await res.json();

  if (!data.ok || !data.result || data.result.length === 0) {
    console.log('❌ 尚未检测到用户消息。');
    console.log('👉 请在手机 Telegram 打开机器人: https://t.me/Binancereminder111_bot');
    console.log('👉 点击 Start 或发送任意一条消息（例如: /start），然后再运行此测试。');
    return;
  }

  const latest = data.result[data.result.length - 1];
  const chat = latest.message?.chat || latest.channel_post?.chat;
  const chatId = chat?.id;
  const userName = chat?.first_name || chat?.username || '用户';

  console.log(`✅ 成功捕获到用户: ${userName} (Chat ID: ${chatId})`);

  const pushRes = await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      chat_id: chatId,
      text: `🎉 <b>【测试成功】币安 Agent 雷达已成功连接！</b>\n\n` +
            `🤖 机器人: @Binancereminder111_bot\n` +
            `🎯 监控标的: <b>$LUMEN DEX 流动性池</b>\n` +
            `⚡ 状态: <b>24/7 监控已就绪</b>。一旦项目方在 PancakeSwap 注入流动性，你将第一时间收到通知！`,
      parse_mode: 'HTML'
    })
  });

  const pushData = await pushRes.json();
  if (pushData.ok) {
    console.log('🚀 欢迎测试消息已成功发送至你的 Telegram 手机端！');
  } else {
    console.log('推送失败:', pushData);
  }
}

test();
