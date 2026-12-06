/**
 * Binance 高频免费行情扫描 + Gemini Flash 低成本 AI 决策 + 自动交易引擎
 * 架构：
 *   第一层（$0 免费）：高频轮询币安现货 1m/5m K线与 24h 异动
 *   第二层（极低成本）：仅在异动触发或手机 /ai 询问时调用 Gemini 2.5 Flash 结构化研判
 *   第三层（安全执行）：默认 Paper 模拟盘推送；开启 liveTrading 后通过 baw market-order swap 成交
 */

import fs from 'fs';
import path from 'path';
import { execSync } from 'child_process';
import { GoogleGenAI } from '@google/genai';

const CONFIG_PATH = path.resolve(process.cwd(), 'trader_config.json');

// BSC 常用资产映射（用于 baw market-order swap 实盘执行）
const BSC_TOKENS = {
  USDT: '0x55d398326f99059fF775485246999027B3197955',
  BNB:  '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee',
  BTCB: '0x7130d2A12B9BCbFAe4f2634d864A1Ee1Ce3Ead9c',
  ETH:  '0x2170Ed0880ac9A755fd29B2688956BD959F933F8'
};

export function loadTraderConfig() {
  try {
    return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf-8'));
  } catch {
    return {
      symbols: ['BTCUSDT', 'BNBUSDT'],
      geminiModel: 'gemini-3.5-flash-lite',
      spikeThresholdPct: 1.5,
      cooldownMinutes: 15,
      liveTrading: false,
      minConfidence: 80,
      maxTradeUsd: 10
    };
  }
}

export async function fetchBinanceMarketSnapshot(symbol) {
  const [tickerRes, klineRes] = await Promise.all([
    fetch(`https://api.binance.com/api/v3/ticker/24hr?symbol=${symbol}`, { signal: AbortSignal.timeout(5000) }),
    fetch(`https://api.binance.com/api/v3/klines?symbol=${symbol}&interval=5m&limit=12`, { signal: AbortSignal.timeout(5000) })
  ]);

  const ticker = await tickerRes.json();
  const klines = await klineRes.json();

  if (!ticker?.lastPrice || !Array.isArray(klines) || klines.length < 2) {
    throw new Error(`无法获取 ${symbol} 行情数据`);
  }

  const price = parseFloat(ticker.lastPrice);
  const change24h = parseFloat(ticker.priceChangePercent);
  const high24h = parseFloat(ticker.highPrice);
  const low24h = parseFloat(ticker.lowPrice);
  const volume24hUsdt = parseFloat(ticker.quoteVolume);

  // 计算最近 5 分钟与 15 分钟涨跌幅
  const prev5mClose = parseFloat(klines[klines.length - 2][4]);
  const change5m = ((price - prev5mClose) / prev5mClose) * 100;

  const prev15mIdx = Math.max(0, klines.length - 4);
  const prev15mClose = parseFloat(klines[prev15mIdx][4]);
  const change15m = ((price - prev15mClose) / prev15mClose) * 100;

  const recentCloses = klines.map(k => parseFloat(k[4]));

  return {
    symbol,
    price,
    change24h,
    change5m,
    change15m,
    high24h,
    low24h,
    volume24hUsdt,
    recent5mCloses: recentCloses
  };
}

export async function analyzeWithGemini(snapshot, customModel) {
  const apiKey = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY;
  if (!apiKey) {
    throw new Error('未配置 GEMINI_API_KEY，请在 .env 中填入免费或付费的 Google AI Studio Key');
  }

  const ai = new GoogleGenAI({ apiKey });
  const model = customModel || 'gemini-3.5-flash-lite';

  const prompt = `你是一个专业的加密货币短线量化交易员。请根据以下币安现货实时行情数据，给出简明客观的交易决策。
标的: ${snapshot.symbol}
当前价: $${snapshot.price}
5分钟涨跌幅: ${snapshot.change5m.toFixed(2)}%
15分钟涨跌幅: ${snapshot.change15m.toFixed(2)}%
24小时涨跌幅: ${snapshot.change24h.toFixed(2)}%
24小时最高/最低: $${snapshot.high24h} / $${snapshot.low24h}
24小时成交额: $${Math.round(snapshot.volume24hUsdt).toLocaleString()}
最近12根5m收盘价序列: ${snapshot.recent5mCloses.join(', ')}

请严格返回 JSON 格式，包含字段：
- action: "BUY" | "SELL" | "HOLD"
- confidence: 0 到 100 的整数
- reason: 不超过60字的中文核心判断依据`;

  const response = await ai.models.generateContent({
    model,
    contents: prompt,
    config: {
      responseMimeType: 'application/json',
      temperature: 0.2
    }
  });

  const text = response.text;
  return JSON.parse(text);
}

// 执行 BSC 链上现货兑换（仅在开启 liveTrading 且满足置信度时调用）
export function executeBscSwap(symbol, action, usdAmount) {
  const asset = symbol.replace('USDT', '');
  const targetAddr = BSC_TOKENS[asset];
  if (!targetAddr) {
    throw new Error(`暂不支持 ${asset} 在 BSC 链上的自动兑换映射`);
  }

  if (action === 'BUY') {
    const cmd = `baw market-order swap --binanceChainId 56 --fromTokenQty ${usdAmount} --fromToken ${BSC_TOKENS.USDT} --toToken ${targetAddr} --json`;
    const out = execSync(cmd, { encoding: 'utf-8', timeout: 30000 });
    return JSON.parse(out);
  }
  throw new Error('当前自动实盘仅开放 USDT 买入，卖出请确认仓位后手动或指令触发');
}

const lastTriggered = new Map();

export async function runHighFreqScan(sendTelegramFn, chatId) {
  const cfg = loadTraderConfig();
  const apiKey = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY;

  for (const symbol of cfg.symbols) {
    try {
      const snap = await fetchBinanceMarketSnapshot(symbol);
      const abs5m = Math.abs(snap.change5m);
      const abs15m = Math.abs(snap.change15m);

      // 只有短线波动超过阈值时才唤醒 Gemini AI，日常扫描花费 $0
      if (abs5m >= cfg.spikeThresholdPct || abs15m >= cfg.spikeThresholdPct * 1.5) {
        const prevTs = lastTriggered.get(symbol) || 0;
        if (Date.now() - prevTs < cfg.cooldownMinutes * 60 * 1000) continue;
        lastTriggered.set(symbol, Date.now());

        if (!apiKey) {
          await sendTelegramFn(
            chatId,
            `⚡ <b>【币安异动警报】</b> <code>${symbol}</code>\n当前价: <b>$${snap.price}</b>\n5m: <b>${snap.change5m.toFixed(2)}%</b> | 15m: <b>${snap.change15m.toFixed(2)}%</b>\n<i>(配置 GEMINI_API_KEY 后可自动附带 AI 买卖建议)</i>`
          );
          continue;
        }

        const aiDecision = await analyzeWithGemini(snap, cfg.geminiModel);
        const emoji = aiDecision.action === 'BUY' ? '🟢' : aiDecision.action === 'SELL' ? '🔴' : '🟡';

        let execNote = '📝 <b>模式</b>: 模拟盘观察 (Paper Mode)';
        if (cfg.liveTrading && aiDecision.action === 'BUY' && aiDecision.confidence >= cfg.minConfidence) {
          try {
            const swapRes = executeBscSwap(symbol, 'BUY', cfg.maxTradeUsd);
            execNote = `⚡ <b>实盘已自动下单</b>: 买入 $${cfg.maxTradeUsd} ${symbol}\n结果: <code>${JSON.stringify(swapRes.data || swapRes)}</code>`;
          } catch (err) {
            execNote = `⚠️ <b>实盘触发失败</b>: ${err.message}`;
          }
        }

        const msg =
          `🤖 <b>【Binance + Gemini AI 异动研判】</b>\n\n` +
          `🪙 <b>标的</b>: <code>${symbol}</code> | 现价: <b>$${snap.price.toLocaleString()}</b>\n` +
          `📊 <b>波动</b>: 5m <b>${snap.change5m.toFixed(2)}%</b> | 24h <b>${snap.change24h.toFixed(2)}%</b>\n` +
          `${emoji} <b>AI 建议</b>: <b>${aiDecision.action}</b> (置信度: <b>${aiDecision.confidence}%</b>)\n` +
          `💡 <b>依据</b>: ${aiDecision.reason}\n\n` +
          `${execNote}`;

        await sendTelegramFn(chatId, msg);
      }
    } catch (e) {
      // 忽略单次网络波动
    }
  }
}
