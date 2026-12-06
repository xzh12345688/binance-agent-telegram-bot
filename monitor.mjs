/**
 * 币安 Agent ID 专属内盘 7x24h 自动化盯盘小秘书
 * 零第三方依赖，原生 Node.js (>= 18) 即可运行
 */

const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const TELEGRAM_CHAT_ID = process.env.TELEGRAM_CHAT_ID;

const API_URL = 'https://web3.binance.com/bapi/defi/v1/public/wallet-direct/buw/wallet/market/token/pulse/rank/list/ai';
const UA = { 'Accept-Encoding': 'identity', 'User-Agent': 'binance-web3/2.0 (Skill)' };

async function fetchTokens(rankType, limit = 10) {
  const body = {
    chainId: '56',
    rankType,
    protocol: [2004],
    tokenVersionFilter: { '2004': ['openfour.meme.AgentIdExclusive'] },
    limit
  };
  try {
    const res = await fetch(API_URL, {
      method: 'POST',
      headers: { ...UA, 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    const json = await res.json();
    return json.data || [];
  } catch (err) {
    console.error(`Fetch rankType ${rankType} failed:`, err.message);
    return [];
  }
}

async function sendTelegramMessage(htmlText) {
  if (!TELEGRAM_BOT_TOKEN || !TELEGRAM_CHAT_ID) {
    console.log('⚠️ 未检测到 TELEGRAM_BOT_TOKEN 或 TELEGRAM_CHAT_ID，打印到控制台：\n');
    console.log(htmlText.replace(/<[^>]+>/g, ''));
    return;
  }

  const url = `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`;
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: TELEGRAM_CHAT_ID,
        text: htmlText,
        parse_mode: 'HTML',
        disable_web_page_preview: true
      })
    });
    const result = await res.json();
    if (result.ok) {
      console.log('✅ Telegram 消息推送成功！');
    } else {
      console.error('❌ Telegram 推送失败:', result.description);
    }
  } catch (err) {
    console.error('❌ 发送 Telegram 请求异常:', err.message);
  }
}

function renderProgressBar(progressNum) {
  const totalBars = 10;
  const filledBars = Math.min(totalBars, Math.max(0, Math.round((progressNum / 100) * totalBars)));
  return '🟩'.repeat(filledBars) + '⬜'.repeat(totalBars - filledBars);
}

async function main() {
  console.log('🔍 开始扫描 Four.meme Agent ID 专属内盘实时数据...');

  // 1. 获取内盘推进中榜单 (Finalizing)
  const finalizing = await fetchTokens(20, 10);
  // 2. 获取最新发行榜单 (New)
  const newTokens = await fetchTokens(10, 5);
  // 3. 获取已毕业外盘榜单 (Migrated)
  const migrated = await fetchTokens(30, 3);

  const nowStr = new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' });

  let msg = `🤖 <b>【币安 Agent ID 专属内盘雷达】</b>\n`;
  msg += `🕒 监控时间: <code>${nowStr}</code> (UTC+8)\n`;
  msg += `🔑 专属特权: 仅限 <b>.ai Agent ID</b> 钱包认购\n`;
  msg += `━━━━━━━━━━━━━━━━━━━━\n\n`;

  // 重点呈现：冲线高进度项目
  msg += `🔥 <b>【内盘冲线关注榜】</b>\n`;
  if (finalizing.length === 0) {
    msg += `<i>暂无高进度项目</i>\n\n`;
  } else {
    for (const item of finalizing.slice(0, 5)) {
      const prog = parseFloat(item.progress || '0');
      const mcap = parseFloat(item.marketCap || '0').toLocaleString('en-US', { maximumFractionDigits: 0 });
      const bar = renderProgressBar(prog);
      msg += `🔹 <b>${item.name}</b> (<code>${item.symbol}</code>)\n`;
      msg += `  📈 进度: <b>${prog.toFixed(1)}%</b> ${bar}\n`;
      msg += `  💰 市值: <b>$${mcap}</b> | 交易量: $${parseFloat(item.volume || '0').toFixed(0)}\n`;
      msg += `  📋 合约: <code>${item.contractAddress}</code>\n`;
      msg += `  🔗 <a href="https://four.meme/token/${item.contractAddress}">在 Four.meme 查看</a> | <a href="https://bscscan.com/address/${item.contractAddress}">BscScan</a>\n\n`;
    }
  }

  // 最新发行
  msg += `🆕 <b>【最新部署发射】</b>\n`;
  if (newTokens.length === 0) {
    msg += `<i>最近暂无新发射项目</i>\n\n`;
  } else {
    for (const item of newTokens.slice(0, 3)) {
      const prog = parseFloat(item.progress || '0').toFixed(1);
      msg += `🔸 <b>${item.name}</b> (<code>${item.symbol}</code>) | 进度: ${prog}%\n`;
      msg += `   <code>${item.contractAddress}</code>\n`;
      msg += `   🔗 <a href="https://four.meme/token/${item.contractAddress}">查看详情</a>\n\n`;
    }
  }

  // 外盘龙头速览
  if (migrated.length > 0) {
    msg += `🎓 <b>【已毕业外盘精选 (DEX)】</b>\n`;
    for (const item of migrated.slice(0, 2)) {
      const mcap = parseFloat(item.marketCap || '0').toLocaleString('en-US', { maximumFractionDigits: 0 });
      msg += `⭐ <b>${item.name}</b> (<code>${item.symbol}</code>) - 市值: $${mcap}\n`;
    }
    msg += `\n`;
  }

  msg += `━━━━━━━━━━━━━━━━━━━━\n`;
  msg += `💡 <i>提示: 如需认购可在对话框输入指令一键构建交易。</i>`;

  await sendTelegramMessage(msg);
}

main();
