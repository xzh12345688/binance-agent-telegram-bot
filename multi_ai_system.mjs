/**
 * 币安现货 + 合约「6-Agent 混合多 AI 协同交易系统」(含聪明钱分析)
 * 融合借鉴：
 *  - TauricResearch/TradingAgents (★126k): Bull vs Bear 多空对抗辩论机制
 *  - virattt/ai-hedge-fund (★65k): 独立风控否决 + 模拟盘账本
 *  - NoFxAiOS/nofx (★13k): 币安现货/U本位合约数据与自动执行
 */

import fs from 'fs';
import path from 'path';
import { GoogleGenAI } from '@google/genai';

const MULTI_LEDGER_PATH = path.resolve(process.cwd(), 'multi_ai_ledger.json');

export const RISK_LIMITS = {
  maxSpotPositionPct: 0.15,     // 现货单笔最大仓位 15% (适配6持仓资金分配)
  maxFuturesPositionPct: 0.12,  // 合约单笔保证金最大 12%
  maxLeverage: 3,               // 合约硬风控最大杠杆 3x
  maxOpenPositions: 6,          // 最多同时持有 6 个仓位
  maxFundingRateAbs: 0.001,     // 资金费率绝对值超过 0.1% 禁止同向追单
  defaultTpPct: 3.0,            // 目标止盈 +3.0% (盈亏比 2:1，适应山寨币波动)
  defaultSlPct: -1.5,           // 目标止损 -1.5%
  minConfidence: 70,            // 主AI最低开仓置信度
  maxChaseLongPct: 1.2,         // 防追高：高于 MA20 超过 +1.2% 禁止做多
  maxChaseShortPct: -1.2        // 防追空：低于 MA20 超过 -1.2% 禁止做空
};

export function loadMultiLedger() {
  if (!fs.existsSync(MULTI_LEDGER_PATH)) {
    const init = {
      initialBalanceUsdt: 1000,
      cashUsdt: 1000,
      positions: [],
      history: [],
      stats: { totalTrades: 0, wins: 0, losses: 0, realizedPnlUsdt: 0 },
      lastDailySummaryDate: '',
      lastAiAnalyzedAt: {},
      lastDecisions: {},
      recentDecisions: []
    };
    fs.writeFileSync(MULTI_LEDGER_PATH, JSON.stringify(init, null, 2) + '\n', 'utf-8');
    return init;
  }
  const data = JSON.parse(fs.readFileSync(MULTI_LEDGER_PATH, 'utf-8'));
  if (!data.stats) data.stats = { totalTrades: 0, wins: 0, losses: 0, realizedPnlUsdt: 0 };
  if (!data.history) data.history = [];
  if (!data.positions) data.positions = [];
  if (!data.lastAiAnalyzedAt) data.lastAiAnalyzedAt = {};
  if (!data.lastDecisions) data.lastDecisions = {};
  if (!data.recentDecisions) data.recentDecisions = [];
  return data;
}

export function beijingDateOf(isoOrDate = new Date()) {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  });
  return fmt.format(new Date(isoOrDate));
}

function recordPipelineDecision(symbol, decision, riskCheck, execResult) {
  const ledger = loadMultiLedger();
  const entry = {
    symbol,
    marketType: decision.marketType,
    action: decision.action,
    leverage: decision.leverage || 1,
    confidence: decision.confidence,
    reason: decision.reason,
    riskPassed: !!riskCheck.passed,
    riskNotes: riskCheck.notes || [],
    execResult,
    at: new Date().toISOString()
  };
  ledger.lastDecisions[symbol] = entry;
  ledger.recentDecisions.unshift(entry);
  ledger.recentDecisions = ledger.recentDecisions.slice(0, 40);
  saveMultiLedger(ledger);
}

export async function formatMultiAiLedgerReport() {
  const ledger = loadMultiLedger();
  let unrealizedTotal = 0;
  const posLines = [];

  for (const pos of ledger.positions) {
    try {
      const snap = await fetchBinanceSpotAndFuturesData(pos.symbol);
      const price = snap.spotPrice;
      const rawPct = pos.action === 'SHORT'
        ? ((pos.entryPrice - price) / pos.entryPrice) * 100
        : ((price - pos.entryPrice) / pos.entryPrice) * 100;
      const roePct = rawPct * (pos.leverage || 1);
      const uPnl = (pos.marginUsd * roePct) / 100;
      unrealizedTotal += uPnl;
      posLines.push(
        `• <code>${pos.symbol}</code> (${pos.marketType} ${pos.action} ${pos.leverage}x)\n` +
        `  开仓 $${pos.entryPrice.toLocaleString()} → 现价 $${price.toLocaleString()}\n` +
        `  浮盈: <b>${uPnl >= 0 ? '+' : ''}$${uPnl.toFixed(2)} (${roePct >= 0 ? '+' : ''}${roePct.toFixed(2)}% ROE)</b>\n` +
        `  止盈 +${pos.tpPct}% / 止损 ${pos.slPct}%`
      );
    } catch {
      posLines.push(`• <code>${pos.symbol}</code> | 保证金 $${(pos.marginUsd || 0).toFixed(0)}`);
    }
  }

  const marginLocked = ledger.positions.reduce((s, p) => s + (p.marginUsd || 0), 0);
  const totalEquity = ledger.cashUsdt + marginLocked + unrealizedTotal;
  const totalReturnPct = ((totalEquity - ledger.initialBalanceUsdt) / ledger.initialBalanceUsdt) * 100;
  const winRate = ledger.stats.totalTrades > 0
    ? ((ledger.stats.wins / ledger.stats.totalTrades) * 100).toFixed(1)
    : '0.0';

  const decisionLines = Object.values(ledger.lastDecisions || {})
    .sort((a, b) => new Date(b.at) - new Date(a.at))
    .slice(0, 6)
    .map(d =>
      `• <code>${d.symbol}</code> ${d.marketType} ${d.action} ${d.leverage}x (${d.confidence}%) — ${d.execResult}`
    );

  return (
    `📊 <b>【6-Agent 多AI模拟盘账本】</b>\n\n` +
    `💎 <b>账户总权益</b>: <b>$${totalEquity.toFixed(2)} USDT</b> (${totalReturnPct >= 0 ? '+' : ''}${totalReturnPct.toFixed(2)}%)\n` +
    `💵 <b>可用现金</b>: $${ledger.cashUsdt.toFixed(2)} | <b>占用保证金</b>: $${marginLocked.toFixed(2)}\n` +
    `📈 <b>已实现盈亏</b>: <b>${ledger.stats.realizedPnlUsdt >= 0 ? '+' : ''}$${ledger.stats.realizedPnlUsdt.toFixed(2)}</b> | 胜率: <b>${winRate}%</b> (${ledger.stats.wins}胜/${ledger.stats.losses}负)\n\n` +
    `📦 <b>当前持仓 (${posLines.length}/${RISK_LIMITS.maxOpenPositions})</b>:\n` +
    (posLines.length ? posLines.join('\n') : '<i>当前空仓，等待 Layer 0 触发后由 6-Agent 开仓</i>') +
    `\n\n🧠 <b>最近研判</b>:\n` +
    (decisionLines.length ? decisionLines.join('\n') : '<i>暂无研判记录</i>')
  );
}

export function saveMultiLedger(data) {
  fs.writeFileSync(MULTI_LEDGER_PATH, JSON.stringify(data, null, 2) + '\n', 'utf-8');
}

// Layer 0: 确定性量化 + 聪明钱数据引擎 ($0 成本，兼容海外云端 IP 与本地网络)
export async function fetchBinanceSpotAndFuturesData(symbol = 'BTCUSDT') {
  // 1. 现货行情：优先使用无地区限制的 Binance 官方行情节点 data-api.binance.vision，备用 api.binance.com
  let spotTicker = null;
  let spotKlines = null;
  for (const base of ['https://data-api.binance.vision', 'https://api.binance.com']) {
    try {
      const [tRes, kRes] = await Promise.all([
        fetch(`${base}/api/v3/ticker/24hr?symbol=${symbol}`, { signal: AbortSignal.timeout(5000) }),
        fetch(`${base}/api/v3/klines?symbol=${symbol}&interval=15m&limit=20`, { signal: AbortSignal.timeout(5000) })
      ]);
      const tJson = await tRes.json();
      const kJson = await kRes.json();
      if (tJson?.lastPrice && Array.isArray(kJson) && kJson.length >= 2) {
        spotTicker = tJson;
        spotKlines = kJson;
        break;
      }
    } catch (_) {}
  }

  if (!spotTicker || !spotKlines) {
    // 兜底：部分仅在币安合约上线的币种（如 VVVUSDT），使用 OKX 全球公开现货与K线接口
    const baseCoin = symbol.replace('USDT', '');
    try {
      const [okxT, okxK] = await Promise.all([
        fetch(`https://www.okx.com/api/v5/market/ticker?instId=${baseCoin}-USDT`, { signal: AbortSignal.timeout(5000) }).then(r => r.json()),
        fetch(`https://www.okx.com/api/v5/market/candles?instId=${baseCoin}-USDT&bar=15m&limit=20`, { signal: AbortSignal.timeout(5000) }).then(r => r.json())
      ]);
      const td = okxT?.data?.[0];
      const kd = okxK?.data;
      if (td?.last && Array.isArray(kd) && kd.length >= 2) {
        const last = parseFloat(td.last);
        const open24 = parseFloat(td.open24h || last);
        spotTicker = {
          lastPrice: td.last,
          priceChangePercent: (((last - open24) / open24) * 100).toString(),
          quoteVolume: td.volCcy24h || '0'
        };
        // OKX candles 倒序返回，[4] 为收盘价
        spotKlines = kd.slice().reverse();
      }
    } catch (_) {}
  }

  if (!spotTicker || !spotKlines) {
    throw new Error(`无法获取 ${symbol} 行情（可能受节点网络限制或未上线）`);
  }

  const spotPrice = parseFloat(spotTicker.lastPrice);
  const closes = spotKlines.map(k => parseFloat(k[4]));
  const ma20 = closes.reduce((a, b) => a + b, 0) / closes.length;
  const devMa20Pct = ((spotPrice - ma20) / ma20) * 100;

  // 2. 合约费率、OI 与聪明钱大户多空比：优先 fapi.binance.com，若被美区 IP 拦截则自动切换 OKX 全球公开合约接口
  let markPrice = spotPrice;
  let fundingRate = 0;
  let oi = 0;
  let smartMoneyLongShortRatio = 1.0;
  let smartMoneyLongAccountPct = 50;
  let takerBuySellRatio = 1.0;

  let binanceFuturesOk = false;
  try {
    const [premiumIdx, openInterest, topPosRes, takerRes] = await Promise.all([
      fetch(`https://fapi.binance.com/fapi/v1/premiumIndex?symbol=${symbol}`, { signal: AbortSignal.timeout(4000) }).then(r => r.json()),
      fetch(`https://fapi.binance.com/fapi/v1/openInterest?symbol=${symbol}`, { signal: AbortSignal.timeout(4000) }).then(r => r.json()),
      fetch(`https://fapi.binance.com/futures/data/topLongShortPositionRatio?symbol=${symbol}&period=15m&limit=3`, { signal: AbortSignal.timeout(4000) }).then(r => r.json()).catch(() => []),
      fetch(`https://fapi.binance.com/futures/data/takerlongshortRatio?symbol=${symbol}&period=15m&limit=3`, { signal: AbortSignal.timeout(4000) }).then(r => r.json()).catch(() => [])
    ]);
    if (premiumIdx?.markPrice) {
      binanceFuturesOk = true;
      markPrice = parseFloat(premiumIdx.markPrice);
      fundingRate = parseFloat(premiumIdx.lastFundingRate || 0);
      oi = parseFloat(openInterest?.openInterest || 0);
      const latestTopPos = Array.isArray(topPosRes) && topPosRes.length > 0 ? topPosRes[topPosRes.length - 1] : null;
      if (latestTopPos) {
        smartMoneyLongShortRatio = parseFloat(latestTopPos.longShortRatio);
        smartMoneyLongAccountPct = parseFloat(latestTopPos.longAccount) * 100;
      }
      const latestTaker = Array.isArray(takerRes) && takerRes.length > 0 ? takerRes[takerRes.length - 1] : null;
      if (latestTaker) {
        takerBuySellRatio = parseFloat(latestTaker.buySellRatio);
      }
    }
  } catch (_) {}

  if (!binanceFuturesOk) {
    const baseCoin = symbol.replace('USDT', '');
    const instId = `${baseCoin}-USDT-SWAP`;
    try {
      const [frRes, oiRes, lsRes] = await Promise.all([
        fetch(`https://www.okx.com/api/v5/public/funding-rate?instId=${instId}`, { signal: AbortSignal.timeout(5000) }).then(r => r.json()),
        fetch(`https://www.okx.com/api/v5/public/open-interest?instId=${instId}`, { signal: AbortSignal.timeout(5000) }).then(r => r.json()),
        fetch(`https://www.okx.com/api/v5/rubik/stat/contracts/long-short-account-ratio?ccy=${baseCoin}&period=15m`, { signal: AbortSignal.timeout(5000) }).then(r => r.json())
      ]);
      if (frRes?.data?.[0]?.fundingRate) fundingRate = parseFloat(frRes.data[0].fundingRate);
      if (oiRes?.data?.[0]?.oiCcy) oi = parseFloat(oiRes.data[0].oiCcy);
      if (lsRes?.data?.[0]?.[1]) {
        smartMoneyLongShortRatio = parseFloat(lsRes.data[0][1]);
        smartMoneyLongAccountPct = (smartMoneyLongShortRatio / (1 + smartMoneyLongShortRatio)) * 100;
      }
    } catch (_) {}
  }

  const basisPct = ((markPrice - spotPrice) / spotPrice) * 100;

  return {
    symbol,
    spotPrice,
    markPrice,
    basisPct,
    fundingRate,
    openInterest: oi,
    change24hPct: parseFloat(spotTicker.priceChangePercent),
    volume24hUsdt: parseFloat(spotTicker.quoteVolume),
    ma20,
    devMa20Pct,
    smartMoneyLongShortRatio,
    smartMoneyLongAccountPct,
    takerBuySellRatio
  };
}

const MODEL_CASCADE = [
  'gemini-3.5-flash-lite',
  'gemini-3.1-flash-lite',
  'gemini-3.8-flash',
  'gemini-3.7-flash',
  'gemini-3.6-flash',
  'gemini-3.5-flash'
];

function extractJson(text) {
  const cleaned = text.replace(/```json\s*/gi, '').replace(/```\s*/g, '').trim();
  return JSON.parse(cleaned);
}

async function callGeminiJson(ai, _preferredModel, systemRole, prompt) {
  let lastErr = null;
  for (const model of MODEL_CASCADE) {
    try {
      const isGemma = model.startsWith('gemma');
      const config = isGemma
        ? { temperature: 0.25 }
        : { responseMimeType: 'application/json', temperature: 0.25 };
      const fullPrompt = isGemma
        ? `[角色设定: ${systemRole}]\n\n${prompt}\n\n请只输出合法的纯 JSON 对象，不要包含任何额外解释或代码块标记。`
        : `[角色设定: ${systemRole}]\n\n${prompt}`;

      const res = await ai.models.generateContent({
        model,
        contents: fullPrompt,
        config
      });
      return extractJson(res.text);
    } catch (err) {
      lastErr = err;
      const msg = String(err?.message || err);
      const isRetryable = msg.includes('429') || msg.includes('503') || msg.includes('RESOURCE_EXHAUSTED') || msg.includes('UNAVAILABLE') || msg.includes('404');
      if (!isRetryable) throw err;
    }
  }
  throw lastErr || new Error('所有接力模型均不可用');
}

// 运行精简版 3 次调用的多 AI 协同决策流水线 (含聪明钱分析 + 多模型自动接力)
export async function runMultiAiPipeline(symbol = 'BTCUSDT', autoPaperExecute = true) {
  const apiKey = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY;
  if (!apiKey) throw new Error('缺少 GEMINI_API_KEY');

  const ai = new GoogleGenAI({ apiKey });
  const model = MODEL_CASCADE[0];

  // Step 0: 确定性数据抓取
  const data = await fetchBinanceSpotAndFuturesData(symbol);
  const marketContext = `
标的: ${data.symbol}
现货价: $${data.spotPrice} | 合约标记价: $${data.markPrice} (期现基差: ${data.basisPct.toFixed(4)}%)
24h涨跌幅: ${data.change24hPct.toFixed(2)}% | 24h成交额: $${Math.round(data.volume24hUsdt).toLocaleString()}
15m 20周期均线(MA20): $${data.ma20.toFixed(2)} (偏离: ${data.devMa20Pct.toFixed(2)}%)
合约资金费率: ${(data.fundingRate * 100).toFixed(4)}% | 合约持仓量(OI): ${data.openInterest.toLocaleString()}
聪明钱数据(币安大户持仓多空比): ${data.smartMoneyLongShortRatio.toFixed(2)} (大户多头占比 ${data.smartMoneyLongAccountPct.toFixed(1)}%)
主动买/卖成交量比(Taker Ratio): ${data.takerBuySellRatio.toFixed(2)}`;

  // 第 1 次调用：3 位专家联合结构化分析 (技术量化 + 合约微观 + 聪明钱)
  const experts = await callGeminiJson(
    ai,
    model,
    '3位联合专家分析师（技术与均值回归 + 合约费率OI + 聪明钱资金流）',
    `请同时从以下3个专业视角分析数据并严格输出JSON：
{
  "tech": { "bias": "BULL"|"BEAR"|"NEUTRAL", "summary": "35字内技术面结论" },
  "futures": { "bias": "BULL"|"BEAR"|"NEUTRAL", "summary": "35字内合约结构结论" },
  "smartMoney": { "bias": "BULL"|"BEAR"|"NEUTRAL", "summary": "35字内聪明钱结论" }
}
${marketContext}`
  );
  const techView = experts.tech || { bias: 'NEUTRAL', summary: '技术面中性' };
  const futuresView = experts.futures || { bias: 'NEUTRAL', summary: '合约面中性' };
  const smartMoneyView = experts.smartMoney || { bias: 'NEUTRAL', summary: '聪明钱中性' };

  // 第 2 次调用：Bull vs Bear 多空对抗辩论层 (借鉴 TauricResearch/TradingAgents)
  const expertSummary = `技术面:${techView.summary}\n合约面:${futuresView.summary}\n聪明钱:${smartMoneyView.summary}`;
  const debate = await callGeminiJson(
    ai,
    model,
    '多空对抗辩论组（Bull 多头辩手 vs Bear 空头辩手）',
    `基于行情与3位专家报告，分别站在多头和空头立场提炼最强反驳论据，严格输出JSON：
{
  "bullArgument": "45字内最强看多做多论据",
  "bearArgument": "45字内最大风险与看空论据"
}
${marketContext}
${expertSummary}`
  );
  const bullCase = { argument: debate.bullArgument || '短线存在反弹动能' };
  const bearCase = { argument: debate.bearArgument || '存在回调与止损风险' };

  // 第 3 次调用：主 AI 决策中心 (Portfolio Manager)
  const decision = await callGeminiJson(
    ai,
    model,
    'Portfolio Manager（主AI决策中心）',
    `综合3位专家与正反双方辩论，决定币安现货或合约操作，输出JSON:
{
  "marketType": "SPOT" | "FUTURES" | "NONE",
  "action": "LONG" | "SHORT" | "HOLD",
  "leverage": 1到3的整数(现货固定为1),
  "confidence": 0到100整数,
  "reason": "50字内最终裁决理由"
}
${marketContext}
多头辩手: ${bullCase.argument}
空头辩手: ${bearCase.argument}`
  );

  // Step 4: 确定性硬风控一票否决引擎 (Deterministic Risk Guard)
  const riskCheck = { passed: true, notes: [] };
  if (decision.action !== 'HOLD') {
    if (decision.confidence < RISK_LIMITS.minConfidence) {
      riskCheck.passed = false;
      riskCheck.notes.push(`置信度 ${decision.confidence}% < 门槛 ${RISK_LIMITS.minConfidence}%`);
    }
    if (decision.marketType === 'SPOT' && decision.action === 'SHORT') {
      riskCheck.passed = false;
      riskCheck.notes.push('现货不支持做空');
    }
    if (decision.marketType === 'FUTURES' && decision.leverage > RISK_LIMITS.maxLeverage) {
      decision.leverage = RISK_LIMITS.maxLeverage;
      riskCheck.notes.push(`杠杆已硬限制为 ${RISK_LIMITS.maxLeverage}x`);
    }
    if (decision.action === 'LONG' && data.fundingRate > RISK_LIMITS.maxFundingRateAbs) {
      riskCheck.passed = false;
      riskCheck.notes.push(`资金费率过高(${(data.fundingRate * 100).toFixed(3)}%)，一票否决追多`);
    }
    if (decision.action === 'SHORT' && data.fundingRate < -RISK_LIMITS.maxFundingRateAbs) {
      riskCheck.passed = false;
      riskCheck.notes.push(`负费率过深(${(data.fundingRate * 100).toFixed(3)}%)，一票否决追空`);
    }
    if (decision.action === 'LONG' && data.devMa20Pct > RISK_LIMITS.maxChaseLongPct) {
      riskCheck.passed = false;
      riskCheck.notes.push(`防追高拦截: 现价已高于MA20 +${data.devMa20Pct.toFixed(2)}% (上限 +${RISK_LIMITS.maxChaseLongPct}%)`);
    }
    if (decision.action === 'SHORT' && data.devMa20Pct < RISK_LIMITS.maxChaseShortPct) {
      riskCheck.passed = false;
      riskCheck.notes.push(`防追空拦截: 现价已低于MA20 ${data.devMa20Pct.toFixed(2)}% (下限 ${RISK_LIMITS.maxChaseShortPct}%)`);
    }
  }

  // Step 5: 若通过硬风控且开启模拟执行，则记录到多AI模拟盘账本
  let execResult = '观望 / 风控拦截，未开仓';
  if (autoPaperExecute && decision.action !== 'HOLD' && riskCheck.passed) {
    const ledger = loadMultiLedger();
    const alreadyOpen = ledger.positions.some(p => p.symbol === data.symbol);
    if (alreadyOpen) {
      execResult = `已有 ${data.symbol} 持仓，跳过重复开仓`;
    } else if (ledger.positions.length >= RISK_LIMITS.maxOpenPositions) {
      execResult = `持仓数量已达上限 (${RISK_LIMITS.maxOpenPositions})`;
    } else {
      const isFutures = decision.marketType === 'FUTURES';
      const marginUsd = Math.min(
        ledger.cashUsdt,
        ledger.initialBalanceUsdt * (isFutures ? RISK_LIMITS.maxFuturesPositionPct : RISK_LIMITS.maxSpotPositionPct)
      );
      if (marginUsd >= 20) {
        const lev = isFutures ? (decision.leverage || 2) : 1;
        ledger.cashUsdt -= marginUsd;
        ledger.positions.push({
          symbol: data.symbol,
          marketType: decision.marketType,
          action: decision.action,
          leverage: lev,
          marginUsd,
          notionalUsd: marginUsd * lev,
          entryPrice: data.spotPrice,
          tpPct: RISK_LIMITS.defaultTpPct,
          slPct: RISK_LIMITS.defaultSlPct,
          reason: decision.reason,
          openedAt: new Date().toISOString()
        });
        saveMultiLedger(ledger);
        execResult = `✅ 已自动模拟开仓 (${decision.marketType} ${decision.action} ${lev}x, 保证金 $${marginUsd.toFixed(0)})`;
      }
    }
  }

  recordPipelineDecision(data.symbol, decision, riskCheck, execResult);

  return {
    data,
    techView,
    futuresView,
    smartMoneyView,
    bullCase,
    bearCase,
    decision,
    riskCheck,
    execResult
  };
}
