/**
 * $LUMEN DEX 流动性池 24/7 自动化秒级监控雷达
 * 实时监测 PancakeSwap V2 / V3 上 $LUMEN 底池创建与资金注入
 */

const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || '';
let TELEGRAM_CHAT_ID = process.env.TELEGRAM_CHAT_ID || '';

const LUMEN_TOKEN = '0xc5655b7653412533e733C034A6CF024776808c50';
const WBNB_TOKEN  = '0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c';
const USDT_TOKEN  = '0x55d398326f99059fF775485246999027B3197955';

const PANCAKE_FACTORY_V2 = '0xcA143Ce32Fe78f1f7019d7d551a6402fC5350c73';
const PANCAKE_FACTORY_V3 = '0x0BFbCF9fa4f9C56B0F40a671Ad40E0805A091865';

const ZERO_ADDR = '0x0000000000000000000000000000000000000000';

const RPCS = [
  'https://bsc-dataseed.binance.org/',
  'https://bsc-rpc.publicnode.com',
  'https://bsc-dataseed1.binance.org',
  'https://bsc-dataseed2.binance.org'
];

async function rpcCall(to, data) {
  for (const rpcUrl of RPCS) {
    try {
      const res = await fetch(rpcUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'eth_call',
          params: [{ to, data }, 'latest']
        }),
        signal: AbortSignal.timeout(4000)
      });
      const json = await res.json();
      if (json && json.result) return json.result;
    } catch (_) {}
  }
  return null;
}

function padAddress(addr) {
  return addr.toLowerCase().replace('0x', '').padStart(64, '0');
}

function padUint(n) {
  return BigInt(n).toString(16).padStart(64, '0');
}

// 自动寻找 Chat ID（如果在 Telegram 给机器人发过任意消息）
async function resolveChatId() {
  if (TELEGRAM_CHAT_ID) return TELEGRAM_CHAT_ID;
  try {
    const res = await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/getUpdates`);
    const json = await res.json();
    if (json.ok && Array.isArray(json.result) && json.result.length > 0) {
      for (let i = json.result.length - 1; i >= 0; i--) {
        const item = json.result[i];
        const chat = item.message?.chat || item.channel_post?.chat;
        if (chat && chat.id) {
          TELEGRAM_CHAT_ID = String(chat.id);
          console.log(`🎯 自动捕获到 Telegram Chat ID: ${TELEGRAM_CHAT_ID} (${chat.first_name || chat.title || 'User'})`);
          return TELEGRAM_CHAT_ID;
        }
      }
    }
  } catch (err) {
    console.error('自动查询 Chat ID 失败:', err.message);
  }
  return null;
}

async function sendTelegramAlert(htmlText) {
  const chatId = await resolveChatId();
  if (!chatId) {
    console.log('\n[控制台警报] (因未绑定 Chat ID，请在 Telegram 打开 @Binancereminder111_bot 发送 /start)：');
    console.log(htmlText.replace(/<[^>]+>/g, ''));
    return false;
  }

  const url = `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`;
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        text: htmlText,
        parse_mode: 'HTML',
        disable_web_page_preview: false
      })
    });
    const result = await res.json();
    if (result.ok) {
      console.log('🚀 Telegram 紧急警报推送成功！');
      return true;
    } else {
      console.error('Telegram 推送返回错误:', result.description);
    }
  } catch (err) {
    console.error('发送 Telegram 警报网络异常:', err.message);
  }
  return false;
}

// 检查 V2 流动性池
async function checkV2Pool(quoteToken, quoteSymbol, quoteDecimals) {
  // getPair(address, address) -> 0xe6a43905
  const callData = '0xe6a43905' + padAddress(LUMEN_TOKEN) + padAddress(quoteToken);
  const pairHex = await rpcCall(PANCAKE_FACTORY_V2, callData);
  if (!pairHex) return null;
  const pairAddr = '0x' + pairHex.slice(26);
  if (pairAddr.toLowerCase() === ZERO_ADDR) return null;

  // 查询储备量 getReserves() -> 0x0902f1ac
  const reservesHex = await rpcCall(pairAddr, '0x0902f1ac');
  if (!reservesHex || reservesHex === '0x') return { pairAddr, active: false, reserveQuote: 0, reserveLumen: 0 };

  const r0Hex = reservesHex.slice(2, 66);
  const r1Hex = reservesHex.slice(66, 130);
  const r0 = BigInt('0x' + r0Hex);
  const r1 = BigInt('0x' + r1Hex);

  const isLumenToken0 = LUMEN_TOKEN.toLowerCase() < quoteToken.toLowerCase();
  const reserveLumenRaw = isLumenToken0 ? r0 : r1;
  const reserveQuoteRaw = isLumenToken0 ? r1 : r0;

  const reserveLumen = Number(reserveLumenRaw / 1000000000000000000n);
  const reserveQuote = Number(reserveQuoteRaw) / Math.pow(10, quoteDecimals);

  return {
    version: 'PancakeSwap V2',
    pairAddr,
    quoteSymbol,
    reserveQuote,
    reserveLumen,
    active: reserveQuote > 0 && reserveLumen > 0
  };
}

// 检查 V3 流动性池
async function checkV3Pool(quoteToken, quoteSymbol, feeTier) {
  // getPool(address, address, uint24) -> 0x1698ee82
  const callData = '0x1698ee82' + padAddress(LUMEN_TOKEN) + padAddress(quoteToken) + padUint(feeTier);
  const poolHex = await rpcCall(PANCAKE_FACTORY_V3, callData);
  if (!poolHex) return null;
  const poolAddr = '0x' + poolHex.slice(26);
  if (poolAddr.toLowerCase() === ZERO_ADDR) return null;

  // 查询池子余额 balanceOf(LUMEN) 与 balanceOf(quote)
  const balLumenHex = await rpcCall(LUMEN_TOKEN, '0x70a08231' + padAddress(poolAddr));
  const balQuoteHex = await rpcCall(quoteToken, '0x70a08231' + padAddress(poolAddr));

  const balLumen = balLumenHex ? Number(BigInt(balLumenHex) / 1000000000000000000n) : 0;
  const balQuote = balQuoteHex ? Number(BigInt(balQuoteHex)) / 1e18 : 0;

  return {
    version: `PancakeSwap V3 (${feeTier / 10000}%)`,
    pairAddr: poolAddr,
    quoteSymbol,
    reserveQuote: balQuote,
    reserveLumen: balLumen,
    active: balQuote > 0 && balLumen > 0
  };
}

let notifiedPairs = new Set();

async function runCheck() {
  const timestamp = new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' });
  console.log(`[${timestamp}] 🔎 正在扫描 PancakeSwap 流动性池状态...`);

  const pools = [
    await checkV2Pool(WBNB_TOKEN, 'WBNB', 18),
    await checkV2Pool(USDT_TOKEN, 'USDT', 18),
    await checkV3Pool(WBNB_TOKEN, 'WBNB', 2500),
    await checkV3Pool(WBNB_TOKEN, 'WBNB', 500)
  ].filter(Boolean);

  let poolFound = false;

  for (const p of pools) {
    if (p.active) {
      poolFound = true;
      if (!notifiedPairs.has(p.pairAddr)) {
        notifiedPairs.add(p.pairAddr);

        const estPrice = p.reserveLumen > 0 ? (p.reserveQuote / p.reserveLumen) : 0;
        const swapUrl = `https://pancakeswap.finance/swap?outputCurrency=${p.quoteSymbol === 'WBNB' ? 'BNB' : USDT_TOKEN}&inputCurrency=${LUMEN_TOKEN}`;
        const dexscreenerUrl = `https://dexscreener.com/bsc/${p.pairAddr}`;

        const msg = `🚨 <b>【重磅！$LUMEN 流动性池已上线开放！】</b> 🚨\n\n` +
          `🔥 <b>交易平台</b>: ${p.version}\n` +
          `🪙 <b>交易标的</b>: LUMEN / ${p.quoteSymbol}\n` +
          `💧 <b>初始储备</b>: <b>${p.reserveQuote.toFixed(4)} ${p.quoteSymbol}</b> + <b>${p.reserveLumen.toLocaleString()} LUMEN</b>\n` +
          `🏷️ <b>预估单价</b>: ~${estPrice.toFixed(8)} ${p.quoteSymbol} / LUMEN\n` +
          `💎 <b>持有 60,000 枚参考估值</b>: ~<b>${(estPrice * 60000).toFixed(3)} ${p.quoteSymbol}</b>\n` +
          `📍 <b>底池地址</b>: <code>${p.pairAddr}</code>\n\n` +
          `⚡ <b>一键变现通道</b>:\n` +
          `👉 <a href="${swapUrl}">前往 PancakeSwap 立即 Swap 卖出</a>\n` +
          `📈 <a href="${dexscreenerUrl}">在 DEX Screener 实时看盘</a>\n` +
          `🔍 <a href="https://bscscan.com/address/${p.pairAddr}">在 BscScan 查看池子</a>\n\n` +
          `🕒 监测时间: <code>${timestamp}</code>`;

        console.log(`🎉 发现有效流动性池: ${p.pairAddr} (${p.version})！发送警报...`);
        await sendTelegramAlert(msg);
      }
    }
  }

  if (!poolFound) {
    console.log(`ℹ️ 当前暂未检测到有效流动性注入，底池尚未开放。保持监控中...`);
  }
}

async function main() {
  const args = process.argv.slice(2);
  const isOnce = args.includes('--once');
  const intervalArg = args.indexOf('--interval');
  const intervalSec = intervalArg !== -1 && args[intervalArg + 1] ? parseInt(args[intervalArg + 1], 10) : 30;

  console.log('🤖 $LUMEN DEX 流动性池 24/7 监控雷达启动中...');
  console.log(`代币合约: ${LUMEN_TOKEN}`);
  console.log(`监控模式: ${isOnce ? '单次扫描' : `循环监控 (每 ${intervalSec} 秒)`}`);

  // 预检 Chat ID
  const chatId = await resolveChatId();
  if (chatId) {
    console.log(`📱 已连接 Telegram 通知接收端: ${chatId}`);
  } else {
    console.log(`⚠️ 提示: 尚未配置 TELEGRAM_CHAT_ID。请先打开手机 Telegram，向机器人 @Binancereminder111_bot 发送一条消息（如 /start），程序将自动捕获！`);
  }

  await runCheck();

  if (!isOnce) {
    setInterval(runCheck, intervalSec * 1000);
  }
}

main().catch(console.error);
