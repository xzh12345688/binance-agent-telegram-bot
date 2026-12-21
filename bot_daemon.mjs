/**
 * 币安 Agent 专属 Telegram 双向遥控小秘书 + 24/7 DEX 流动性雷达 + 自动 Claim 引擎
 * 支持：
 * 1. 每 30 秒扫描 PancakeSwap V2/V3 $LUMEN 流动性池
 * 2. 每 5 分钟自动扫描可认领的 Lumen Findings NFT 并调用本地 baw 自动 Claim
 * 3. Telegram 手机端发送 /claim /balance /status /help 遥控执行
 */

import fs from 'fs';
import path from 'path';
import { execSync } from 'child_process';
import { checkPriceAlerts, fetchSpotPrice, loadAlerts } from './price_watcher.mjs';
import {
  analyzeWithGemini,
  fetchBinanceMarketSnapshot,
  loadTraderConfig,
  runHighFreqScan
} from './gemini_trader.mjs';
import { formatLedgerReport, runPaperStrategyTick } from './paper_trader.mjs';
import { runMultiAiPipeline } from './multi_ai_system.mjs';

// 加载本地 .env（云端 GitHub Actions 使用环境变量 Secrets）
const envPath = path.resolve(process.cwd(), '.env');
if (fs.existsSync(envPath)) {
  for (const line of fs.readFileSync(envPath, 'utf-8').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq > 0) {
      const k = trimmed.slice(0, eq).trim();
      const v = trimmed.slice(eq + 1).trim();
      if (!process.env[k]) process.env[k] = v;
    }
  }
}

const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || '';
const ALLOWED_CHAT_ID = process.env.TELEGRAM_CHAT_ID || '';

if (!TELEGRAM_BOT_TOKEN || !ALLOWED_CHAT_ID) {
  console.error('❌ 缺少 TELEGRAM_BOT_TOKEN 或 TELEGRAM_CHAT_ID，请配置 .env 或环境变量。');
  process.exit(1);
}

const USER_WALLET = '0x44dB9398802AC1B214F070f55Bfcc40F944C575F';

// 合约配置
const LUMEN_NFT = '0x4158B701EaA30E8FaDBaA526F70780A38318c1C4';
const LUMEN_TOKEN = '0xc5655b7653412533e733C034A6CF024776808c50';
const LUMEN_CLAIM = '0xfBaf998334e3ad792E4b107f284D25E4c3A443C0';

const CTX_NODE = '0x08b1323a74530BEDd2188b458eBcC856315d8E0f';

const WBNB_TOKEN = '0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c';
const USDT_TOKEN = '0x55d398326f99059fF775485246999027B3197955';
const PANCAKE_FACTORY_V2 = '0xcA143Ce32Fe78f1f7019d7d551a6402fC5350c73';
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
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_call', params: [{ to, data }, 'latest'] }),
        signal: AbortSignal.timeout(4000)
      });
      const json = await res.json();
      if (json && json.result) return json.result;
    } catch (_) {}
  }
  return null;
}

function pad(a) { return a.toLowerCase().replace('0x', '').padStart(64, '0'); }
function padUint(n) { return BigInt(n).toString(16).padStart(64, '0'); }

async function sendTelegram(chatId, text) {
  try {
    const res = await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        text,
        parse_mode: 'HTML',
        disable_web_page_preview: true
      })
    });
    return (await res.json()).ok;
  } catch (e) {
    console.error('sendTelegram error:', e.message);
    return false;
  }
}

function getBawStatus() {
  try {
    const out = execSync('baw wallet status --json', { encoding: 'utf-8', timeout: 15000 });
    const parsed = JSON.parse(out);
    return parsed?.data?.status || 'UNKNOWN';
  } catch (e) {
    return 'ERROR';
  }
}

function executeBawCall(to, valueWei, inputData) {
  const previewCmd = `baw contract-call preview --binanceChainId 56 --from ${USER_WALLET} --to ${to} --value ${valueWei} --inputData ${inputData} --json`;
  const previewOut = execSync(previewCmd, { encoding: 'utf-8', timeout: 30000 });
  const previewJson = JSON.parse(previewOut);
  if (!previewJson.success || !previewJson.data?.requestId) {
    throw new Error(previewJson.message || 'Preview failed');
  }
  const requestId = previewJson.data.requestId;
  const execCmd = `baw contract-call execute --requestId ${requestId} --json`;
  const execOut = execSync(execCmd, { encoding: 'utf-8', timeout: 30000 });
  const execJson = JSON.parse(execOut);
  if (!execJson.success || !execJson.data?.txHash) {
    throw new Error(execJson.message || 'Execute failed');
  }
  return execJson.data.txHash;
}

// 查询用户持有的 Lumen Findings Token ID（通过 Transfer 日志扫描或已知 ID）
async function checkLumenClaimables(autoExecute = false) {
  const openHex = await rpcCall(LUMEN_CLAIM, '0x4b8bcb58');
  const isOpen = openHex && parseInt(openHex, 16) === 1;
  if (!isOpen) return { open: false, items: [] };

  const feeStdHex = await rpcCall(LUMEN_CLAIM, '0x99d32fc4');
  const feeHighHex = await rpcCall(LUMEN_CLAIM, '0x4e28da5f');
  const feeStd = feeStdHex ? BigInt(feeStdHex).toString() : null;
  const feeHigh = feeHighHex ? BigInt(feeHighHex).toString() : null;

  // 检查已知或最近铸造的 Token IDs（可通过环境变量 LUMEN_TOKEN_IDS 扩展）
  const knownIds = (process.env.LUMEN_TOKEN_IDS || '20515')
    .split(',')
    .map(s => parseInt(s.trim(), 10))
    .filter(n => !isNaN(n) && n > 0);

  const items = [];
  for (const id of knownIds) {
    const ownerHex = await rpcCall(LUMEN_NFT, '0x6352211e' + padUint(id));
    if (!ownerHex || ('0x' + ownerHex.slice(26)).toLowerCase() !== USER_WALLET.toLowerCase()) continue;

    const expHex = await rpcCall(LUMEN_NFT, '0xf390add1' + padUint(id));
    const exp = expHex ? parseInt(expHex, 16) : 0;
    const sealedHex = await rpcCall(LUMEN_NFT, '0x2c1758c1' + padUint(exp));
    const isSealed = sealedHex && parseInt(sealedHex, 16) === 1;

    const claimedHex = await rpcCall(LUMEN_CLAIM, '0x4c80ee12' + padUint(id));
    const isClaimed = claimedHex && parseInt(claimedHex, 16) === 1;

    const amtHex = await rpcCall(LUMEN_CLAIM, '0x23b221a0' + padUint(id));
    const amt = amtHex ? Number(BigInt(amtHex) / 1000000000000000000n) : 0;

    const clsHex = await rpcCall(LUMEN_NFT, '0x4324aa21' + padUint(id));
    const cls = clsHex ? parseInt(clsHex, 16) : 4;

    if (isClaimed) {
      items.push({ id, status: 'CLAIMED', amt });
    } else if (!isSealed) {
      items.push({ id, status: 'UNSEALED', exp });
    } else if (amt > 0) {
      const feeWei = (cls === 2 || cls === 3) ? feeHigh : feeStd;
      if (autoExecute && feeWei) {
        const walletStatus = getBawStatus();
        if (walletStatus !== 'CONNECTED') {
          items.push({ id, status: 'WALLET_UNCONNECTED', amt, walletStatus });
        } else {
          try {
            const calldata = '0x379607f5' + padUint(id);
            const txHash = executeBawCall(LUMEN_CLAIM, feeWei, calldata);
            items.push({ id, status: 'EXECUTED', amt, txHash });
          } catch (err) {
            items.push({ id, status: 'ERROR', amt, error: err.message });
          }
        }
      } else {
        items.push({ id, status: 'CLAIMABLE', amt });
      }
    }
  }
  return { open: true, items };
}

// 查询钱包余额
async function handleBalance(chatId) {
  await sendTelegram(chatId, '⏳ 正在实时查询链上资产数据...');

  let bnbBal = '0';
  try {
    const res = await fetch('https://bsc-dataseed.binance.org/', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_getBalance', params: [USER_WALLET, 'latest'] })
    });
    const hex = (await res.json()).result;
    bnbBal = (Number(BigInt(hex)) / 1e18).toFixed(4);
  } catch (_) {}

  let lumenBal = '0';
  try {
    const hex = await rpcCall(LUMEN_TOKEN, '0x70a08231' + pad(USER_WALLET));
    if (hex) lumenBal = Number(BigInt(hex) / 1000000000000000000n).toLocaleString();
  } catch (_) {}

  let lumenNftCount = 0;
  let ctxNftCount = 0;
  try {
    const hex1 = await rpcCall(LUMEN_NFT, '0x70a08231' + pad(USER_WALLET));
    if (hex1) lumenNftCount = parseInt(hex1, 16);
    const hex2 = await rpcCall(CTX_NODE, '0x70a08231' + pad(USER_WALLET));
    if (hex2) ctxNftCount = parseInt(hex2, 16);
  } catch (_) {}

  const now = new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' });
  const bawStatus = getBawStatus();

  const msg =
`💼 <b>【币安 Agent 钱包实时资产看板】</b>

👤 <b>绑定身份</b>: <code>germany.ai</code>
📍 <b>钱包地址</b>: <code>${USER_WALLET}</code>
🔌 <b>本地钱包状态</b>: ${bawStatus === 'CONNECTED' ? '🟢 CONNECTED (支持自动 Claim)' : `🔴 ${bawStatus} (需扫码重新登录)`}

💰 <b>主要代币持仓</b>:
• <b>BNB (Gas)</b>: <b>${bnbBal} BNB</b>
• <b>$LUMEN</b>: <b>${lumenBal} 枚</b>

🎨 <b>持有 NFT 凭证</b>:
• <b>Lumen Findings (FIND)</b>: <b>${lumenNftCount} 枚</b>
• <b>Contextgraph Nodes (NODE)</b>: <b>${ctxNftCount} 枚</b>

🕒 查询时间: <code>${now}</code>`;

  await sendTelegram(chatId, msg);
}

// 遥控 Claim 执行
async function handleClaim(chatId) {
  await sendTelegram(chatId, '🔎 <b>收到遥控指令！</b>正在扫描并尝试自动认领可领取合约...');

  const res = await checkLumenClaimables(true);
  const lines = [];

  if (!res.open) {
    lines.push('🔹 <b>Lumen Claim</b>: ⏸ 合约认领通道暂未开放');
  } else if (res.items.length === 0) {
    lines.push('🔹 <b>Lumen Findings</b>: 暂无持有或待扫描的 NFT');
  } else {
    for (const item of res.items) {
      if (item.status === 'EXECUTED') {
        lines.push(`🎉 <b>Lumen Finding #${item.id}</b>: 🟢 <b>已自动认领 ${item.amt.toLocaleString()} $LUMEN！</b>\n   🔗 <a href="https://bscscan.com/tx/${item.txHash}">查看链上交易</a>`);
      } else if (item.status === 'CLAIMED') {
        lines.push(`🔹 <b>Lumen Finding #${item.id}</b>: 🟢 已认领过 (${item.amt.toLocaleString()} $LUMEN)`);
      } else if (item.status === 'UNSEALED') {
        lines.push(`🔹 <b>Lumen Finding #${item.id}</b>: ⏳ 第 ${item.exp} 期尚未封存`);
      } else if (item.status === 'WALLET_UNCONNECTED') {
        lines.push(`⚠️ <b>Lumen Finding #${item.id}</b>: 可认领 ${item.amt.toLocaleString()} $LUMEN，但本地 Agent 钱包处于 <code>${item.walletStatus}</code> 状态，请先在电脑端扫码登录 <code>baw</code>！`);
      } else if (item.status === 'ERROR') {
        lines.push(`❌ <b>Lumen Finding #${item.id}</b>: 自动认领失败 (${item.error})`);
      }
    }
  }

  const now = new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' });
  const reply =
`📋 <b>【链上代币自动认领报告】</b>\n\n` +
lines.join('\n\n') +
`\n\n🕒 报告时间: <code>${now}</code>`;

  await sendTelegram(chatId, reply);
}

// 查询开盘状态
async function handleStatus(chatId) {
  await sendTelegram(chatId, '🔎 正在检测 PancakeSwap 最新底池状态...');

  const pairWbnbHex = await rpcCall(PANCAKE_FACTORY_V2, '0xe6a43905' + pad(LUMEN_TOKEN) + pad(WBNB_TOKEN));
  const pairUsdtHex = await rpcCall(PANCAKE_FACTORY_V2, '0xe6a43905' + pad(LUMEN_TOKEN) + pad(USDT_TOKEN));

  const pairWbnb = pairWbnbHex ? '0x' + pairWbnbHex.slice(26) : ZERO_ADDR;
  const pairUsdt = pairUsdtHex ? '0x' + pairUsdtHex.slice(26) : ZERO_ADDR;

  const isWbnbOpen = pairWbnb.toLowerCase() !== ZERO_ADDR;
  const isUsdtOpen = pairUsdt.toLowerCase() !== ZERO_ADDR;

  const now = new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' });

  const msg =
`📊 <b>【$LUMEN DEX 流动性池监控状态】</b>

• <b>PancakeSwap V2 (WBNB 池)</b>: ${isWbnbOpen ? '🟢 <b>已上线！</b>' : '⚪ <b>尚未开放 (储备 0)</b>'}
• <b>PancakeSwap V2 (USDT 池)</b>: ${isUsdtOpen ? '🟢 <b>已上线！</b>' : '⚪ <b>尚未开放 (储备 0)</b>'}

⚡ <b>盯盘状态</b>: 🟢 <b>本地 30 秒雷达 + 云端每 8 小时巡检运行中</b>
🕒 检测时间: <code>${now}</code>`;

  await sendTelegram(chatId, msg);
}

async function handleHelp(chatId) {
  const msg =
`🤖 <b>【币安 Agent Telegram 手机遥控指令集】</b>

👉 <code>/claim</code> 或 <b>认领</b>
扫描已封存项目并调用本地钱包自动 Claim

👉 <code>/balance</code> 或 <b>余额</b>
查询钱包 BNB、LUMEN 余额、NFT 与登录状态

👉 <code>/price</code> 或 <b>价格</b>
查看 BTC 实时价格与当前监控的价格提醒列表

👉 <code>/ai BTC</code> 或 <b>分析 BNB</b>
立刻调用 Gemini AI 分析指定币种的币安实时盘面

👉 <code>/pnl</code> 或 <b>模拟盘</b>
查看 1,000 U 模拟盘账本、当前持仓与自动止盈止损状态

👉 <code>/multi BTC</code> 或 <b>多AI协同</b>
启动 5-Agent 多AI协同研判（现货+合约+多空辩论+硬风控）

👉 <code>/status</code> 或 <b>状态</b>
查询 $LUMEN 在 PancakeSwap 的最新底池状态

👉 <code>/help</code> 或 <b>帮助</b>
调出此指令菜单`;

  await sendTelegram(chatId, msg);
}

async function handleMultiAi(chatId, rawText) {
  let sym = 'BTCUSDT';
  const match = rawText.toUpperCase().match(/\b([A-Z]{2,10})(USDT)?\b/);
  if (match && !['MULTI', 'AI'].includes(match[1])) {
    sym = match[1].endsWith('USDT') ? match[1] : `${match[1]}USDT`;
  }
  await sendTelegram(chatId, `🧠 正在召集 <b>5-Agent 多AI协同团队</b>（现货+合约+多空辩论）会诊 <code>${sym}</code>...`);
  try {
    const r = await runMultiAiPipeline(sym, true);
    const d = r.decision;
    const msg =
`🏛️ <b>【币安现货+合约 多AI协同会诊报告】</b>

🪙 <b>标的</b>: <code>${r.data.symbol}</code> | 现货 <b>$${r.data.spotPrice.toLocaleString()}</b> | 合约费率 <b>${(r.data.fundingRate * 100).toFixed(4)}%</b>

1️⃣ <b>专家并行分析</b>:
• 📈 技术量化员 (${r.techView.bias}): ${r.techView.summary}
• 📊 合约微观员 (${r.futuresView.bias}): ${r.futuresView.summary}
• 🐋 聪明钱追踪 (${r.smartMoneyView?.bias || 'NEUTRAL'}): ${r.smartMoneyView?.summary || '大户多空比 ' + r.data.smartMoneyLongShortRatio.toFixed(2)}

2️⃣ <b>多空对抗辩论</b>:
• 🐂 多头辩手: ${r.bullCase.argument}
• 🐻 空头辩手: ${r.bearCase.argument}

3️⃣ <b>主AI裁决 & 硬风控</b>:
• 🎯 最终决策: <b>${d.marketType} ${d.action} ${d.leverage}x</b> (置信度 <b>${d.confidence}%</b>)
• 💡 裁决理由: ${d.reason}
• 🛡️ 硬风控检查: ${r.riskCheck.passed ? '🟢 通过' : '🔴 拦截'} ${r.riskCheck.notes.join('; ')}
• ⚡ 执行结果: <b>${r.execResult}</b>`;
    await sendTelegram(chatId, msg);
  } catch (e) {
    await sendTelegram(chatId, `❌ 多AI会诊失败: ${e.message}`);
  }
}

async function handleAiAnalyze(chatId, rawText) {
  let sym = 'BTCUSDT';
  const match = rawText.toUpperCase().match(/\b([A-Z]{2,10})(USDT)?\b/);
  if (match && !['AI', 'ANALYZE'].includes(match[1])) {
    sym = match[1].endsWith('USDT') ? match[1] : `${match[1]}USDT`;
  } else {
    const parts = rawText.trim().split(/\s+/);
    if (parts.length > 1) {
      const token = parts[1].toUpperCase();
      sym = token.endsWith('USDT') ? token : `${token}USDT`;
    }
  }

  await sendTelegram(chatId, `🤖 正在拉取币安 <code>${sym}</code> 实时盘面并请 Gemini AI 研判...`);
  try {
    const cfg = loadTraderConfig();
    const snap = await fetchBinanceMarketSnapshot(sym);
    const aiRes = await analyzeWithGemini(snap, cfg.geminiModel);
    const emoji = aiRes.action === 'BUY' ? '🟢' : aiRes.action === 'SELL' ? '🔴' : '🟡';
    const msg =
`🤖 <b>【Gemini AI 实时盘面研判】</b>

🪙 <b>标的</b>: <code>${snap.symbol}</code>
💰 <b>当前价</b>: <b>$${snap.price.toLocaleString()}</b>
📊 <b>波动</b>: 5m <b>${snap.change5m.toFixed(2)}%</b> | 15m <b>${snap.change15m.toFixed(2)}%</b> | 24h <b>${snap.change24h.toFixed(2)}%</b>

${emoji} <b>操作建议</b>: <b>${aiRes.action}</b> (置信度: <b>${aiRes.confidence}%</b>)
💡 <b>判断依据</b>: ${aiRes.reason}
📝 <b>当前交易模式</b>: ${cfg.liveTrading ? '⚡ 实盘自动执行' : '🛡️ 模拟盘观察 (Paper Mode)'}`;
    await sendTelegram(chatId, msg);
  } catch (e) {
    await sendTelegram(chatId, `❌ AI 研判失败: ${e.message}`);
  }
}

async function handlePrice(chatId) {
  try {
    const btcPrice = await fetchSpotPrice('BTCUSDT');
    const alerts = loadAlerts();
    const active = alerts.filter(a => !a.triggered);
    const lines = active.map(a => `• <code>${a.symbol}</code> ${a.direction === 'below' ? '≤' : '≥'} <b>$${a.targetPrice.toLocaleString()}</b> (监控中)`);
    const msg =
`📈 <b>【现货行情与价格提醒看板】</b>

🪙 <b>BTC/USDT 当前价</b>: <b>$${btcPrice.toLocaleString()}</b>

🔔 <b>生效中的价格提醒</b>:
${lines.length ? lines.join('\n') : '暂无生效中的价格提醒'}`;
    await sendTelegram(chatId, msg);
  } catch (e) {
    await sendTelegram(chatId, `❌ 获取价格失败: ${e.message}`);
  }
}

let notifiedPairs = new Set();
async function backgroundLiquidityCheck() {
  try {
    const pairWbnbHex = await rpcCall(PANCAKE_FACTORY_V2, '0xe6a43905' + pad(LUMEN_TOKEN) + pad(WBNB_TOKEN));
    if (pairWbnbHex) {
      const pairAddr = '0x' + pairWbnbHex.slice(26);
      if (pairAddr.toLowerCase() !== ZERO_ADDR && !notifiedPairs.has(pairAddr)) {
        const resvHex = await rpcCall(pairAddr, '0x0902f1ac');
        if (resvHex && resvHex !== '0x') {
          notifiedPairs.add(pairAddr);
          const swapUrl = `https://pancakeswap.finance/swap?outputCurrency=BNB&inputCurrency=${LUMEN_TOKEN}`;
          const alertMsg =
            `🚨 <b>【重磅！$LUMEN 流动性池已上线开放！】</b> 🚨\n\n` +
            `🔥 <b>底池地址</b>: <code>${pairAddr}</code>\n` +
            `👉 <a href="${swapUrl}">前往 PancakeSwap 立即 Swap 卖出</a>`;
          await sendTelegram(ALLOWED_CHAT_ID, alertMsg);
        }
      }
    }
  } catch (_) {}
}

// 每 5 分钟自动检查并执行可 Claim 的项目
async function backgroundAutoClaim() {
  try {
    const res = await checkLumenClaimables(true);
    for (const item of res.items) {
      if (item.status === 'EXECUTED') {
        await sendTelegram(
          ALLOWED_CHAT_ID,
          `🎉 <b>【自动 Claim 成功通知】</b>\n\nLumen Finding #${item.id} 已自动认领 <b>${item.amt.toLocaleString()} $LUMEN</b>！\n🔗 <a href="https://bscscan.com/tx/${item.txHash}">查看链上交易</a>`
        );
      }
    }
  } catch (_) {}
}

async function startTelegramPoller() {
  console.log(`🤖 Telegram 遥控 & 自动 Claim 机器人已启动，监听用户: ${ALLOWED_CHAT_ID}...`);
  let offset = 0;

  setInterval(backgroundLiquidityCheck, 30000);
  setInterval(() => checkPriceAlerts(sendTelegram, ALLOWED_CHAT_ID), 30000);
  setInterval(() => runHighFreqScan(sendTelegram, ALLOWED_CHAT_ID), 15000);
  setInterval(() => runPaperStrategyTick(sendTelegram, ALLOWED_CHAT_ID), 15000);
  setInterval(backgroundAutoClaim, 5 * 60 * 1000);

  // 启动时立即跑一轮模拟盘策略扫描
  runPaperStrategyTick(sendTelegram, ALLOWED_CHAT_ID).catch(() => {});

  while (true) {
    try {
      const res = await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/getUpdates?offset=${offset}&timeout=25`, {
        signal: AbortSignal.timeout(30000)
      });
      const data = await res.json();

      if (data.ok && Array.isArray(data.result)) {
        for (const update of data.result) {
          offset = update.update_id + 1;
          const msg = update.message;
          if (!msg || !msg.text) continue;

          const fromId = String(msg.chat.id);
          const text = msg.text.trim();

          if (fromId !== ALLOWED_CHAT_ID) {
            await sendTelegram(fromId, '⛔ 未经授权的访问。');
            continue;
          }

          const lower = text.toLowerCase();
          if (lower.startsWith('/claim') || text.includes('认领') || text.includes('claim')) {
            await handleClaim(fromId);
          } else if (lower.startsWith('/balance') || text.includes('余额') || text.includes('资产') || text.includes('查一下')) {
            await handleBalance(fromId);
          } else if (lower.startsWith('/status') || text.includes('状态') || text.includes('底池') || text.includes('进度')) {
            await handleStatus(fromId);
          } else if (lower.startsWith('/multi') || text.includes('多ai') || text.includes('多AI') || text.includes('协同')) {
            await handleMultiAi(fromId, text);
          } else if (lower.startsWith('/ai') || text.includes('分析')) {
            await handleAiAnalyze(fromId, text);
          } else if (lower.startsWith('/pnl') || text.includes('模拟盘') || text.includes('账本') || text.includes('盈亏')) {
            await sendTelegram(fromId, await formatLedgerReport());
          } else if (lower.startsWith('/price') || text.includes('价格') || text.includes('btc')) {
            await handlePrice(fromId);
          } else if (lower.startsWith('/help') || text.includes('帮助') || text.includes('菜单') || lower.startsWith('/start')) {
            await handleHelp(fromId);
          } else {
            await sendTelegram(fromId, `🤖 收到指令: <code>${text}</code>\n输入 <code>/help</code> 查看所有指令。`);
          }
        }
      }
    } catch (_) {
      await new Promise(r => setTimeout(r, 2000));
    }
  }
}

startTelegramPoller();
