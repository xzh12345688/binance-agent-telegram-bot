/**
 * 币安现货 + 合约「混合多 AI 协同交易系统」(Hybrid Multi-AI Desk)
 * 融合借鉴：
 *  - TauricResearch/TradingAgents (★126k): Bull vs Bear 多空对抗辩论机制
 *  - virattt/ai-hedge-fund (★65k): 独立风控否决 + 模拟盘账本
 *  - NoFxAiOS/nofx (★13k): 币安现货/U本位合约数据与 Frontier/Autopilot 双模执行
 *  - 用户架构图: 专业子 Agent 分工 + 主决策中心 + 独立风控
 */

import fs from 'fs';
import path from 'path';
import { GoogleGenAI } from '@google/genai';

const MULTI_LEDGER_PATH = path.resolve(process.cwd(), 'multi_ai_ledger.json');

export const RISK_LIMITS = {
  maxSpotPositionPct: 0.25,     // 现货单笔最大仓位 25%
  maxFuturesPositionPct: 0.15,  // 合约单笔保证金最大 15%
  maxLeverage: 3,               // 合约硬风控最大杠杆 3x
  maxFundingRateAbs: 0.001,     // 资金费率绝对值超过 0.1% 禁止同向追单
  defaultTpPct: 1.5,            // 止盈 +1.5%
  defaultSlPct: -0.9,           // 止损 -0.9%
  minConfidence: 70             // 主AI最低开仓置信度
};

export function loadMultiLedger() {
  if (!fs.existsSync(MULTI_LEDGER_PATH)) {
    const init = {
      initialBalanceUsdt: 1000,
      cashUsdt: 1000,
      positions: [],
      history: []
    };
    fs.writeFileSync(MULTI_LEDGER_PATH, JSON.stringify(init, null, 2) + '\n', 'utf-8');
    return init;
  }
  return JSON.parse(fs.readFileSync(MULTI_LEDGER_PATH, 'utf-8'));
}

export function saveMultiLedger(data) {
  fs.writeFileSync(MULTI_LEDGER_PATH, JSON.stringify(data, null, 2) + '\n', 'utf-8');
}

// Layer 0: 确定性量化数据引擎 ($0 成本，同时拉取币安现货 + U本位合约数据)
export async function fetchBinanceSpotAndFuturesData(symbol = 'BTCUSDT') {
  const [spotTicker, spotKlines, premiumIdx, openInterest] = await Promise.all([
    fetch(`https://api.binance.com/api/v3/ticker/24hr?symbol=${symbol}`, { signal: AbortSignal.timeout(5000) }).then(r => r.json()),
    fetch(`https://api.binance.com/api/v3/klines?symbol=${symbol}&interval=15m&limit=20`, { signal: AbortSignal.timeout(5000) }).then(r => r.json()),
    fetch(`https://fapi.binance.com/fapi/v1/premiumIndex?symbol=${symbol}`, { signal: AbortSignal.timeout(5000) }).then(r => r.json()),
    fetch(`https://fapi.binance.com/fapi/v1/openInterest?symbol=${symbol}`, { signal: AbortSignal.timeout(5000) }).then(r => r.json())
  ]);

  const spotPrice = parseFloat(spotTicker.lastPrice);
  const markPrice = parseFloat(premiumIdx.markPrice || spotPrice);
  const fundingRate = parseFloat(premiumIdx.lastFundingRate || 0);
  const oi = parseFloat(openInterest.openInterest || 0);
  const closes = Array.isArray(spotKlines) ? spotKlines.map(k => parseFloat(k[4])) : [spotPrice];
  const ma20 = closes.reduce((a, b) => a + b, 0) / closes.length;
  const devMa20Pct = ((spotPrice - ma20) / ma20) * 100;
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
    devMa20Pct
  };
}

async function callGeminiJson(ai, model, systemRole, prompt) {
  const res = await ai.models.generateContent({
    model,
    contents: `[角色设定: ${systemRole}]\n\n${prompt}`,
    config: { responseMimeType: 'application/json', temperature: 0.25 }
  });
  return JSON.parse(res.text);
}

// 运行完整的多 AI 协同决策流水线
export async function runMultiAiPipeline(symbol = 'BTCUSDT', autoPaperExecute = true) {
  const apiKey = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY;
  if (!apiKey) throw new Error('缺少 GEMINI_API_KEY');

  const ai = new GoogleGenAI({ apiKey });
  const model = 'gemini-3.5-flash-lite';

  // Step 0: 确定性数据抓取
  const data = await fetchBinanceSpotAndFuturesData(symbol);
  const marketContext = `
标的: ${data.symbol}
现货价: $${data.spotPrice} | 合约标记价: $${data.markPrice} (期现基差: ${data.basisPct.toFixed(4)}%)
24h涨跌幅: ${data.change24hPct.toFixed(2)}% | 24h成交额: $${Math.round(data.volume24hUsdt).toLocaleString()}
15m 20周期均线(MA20): $${data.ma20.toFixed(2)} (偏离: ${data.devMa20Pct.toFixed(2)}%)
合约资金费率: ${(data.fundingRate * 100).toFixed(4)}% | 当前合约持仓量(OI): ${data.openInterest.toLocaleString()} 币`;

  // Step 1: 两个并行专家 Agent (技术量化 + 合约微观结构)
  const [techView, futuresView] = await Promise.all([
    callGeminiJson(
      ai,
      model,
      'Technical & Quant Agent（技术与均值回归分析师）',
      `分析以下数据并输出JSON: { "bias": "BULL"|"BEAR"|"NEUTRAL", "summary": "35字内技术面结论" }\n${marketContext}`
    ),
    callGeminiJson(
      ai,
      model,
      'Futures Microstructure Agent（合约资金费率与OI微观分析师）',
      `分析资金费率、基差与OI拥挤度并输出JSON: { "bias": "BULL"|"BEAR"|"NEUTRAL", "summary": "35字内合约结构结论" }\n${marketContext}`
    )
  ]);

  // Step 2: Bull vs Bear 对抗辩论层 (借鉴 TauricResearch/TradingAgents)
  const [bullCase, bearCase] = await Promise.all([
    callGeminiJson(
      ai,
      model,
      'Bull Researcher（多头辩手）',
      `基于行情与专家报告，找出最强看多做多理由，输出JSON: { "argument": "45字内核心看多论据" }\n${marketContext}\n技术面:${techView.summary}\n合约面:${futuresView.summary}`
    ),
    callGeminiJson(
      ai,
      model,
      'Bear Researcher（空头辩手）',
      `基于行情与专家报告，找出最大风险与看空理由，输出JSON: { "argument": "45字内核心看空/风险论据" }\n${marketContext}\n技术面:${techView.summary}\n合约面:${futuresView.summary}`
    )
  ]);

  // Step 3: 主 AI 决策中心 (Portfolio Manager)
  const decision = await callGeminiJson(
    ai,
    model,
    'Portfolio Manager（主AI决策中心）',
    `综合正反双方辩论，决定币安现货或合约操作，输出JSON:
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
      riskCheck.notes.push(`置信度 ${decision.confidence}% 低于风控门槛 ${RISK_LIMITS.minConfidence}%`);
    }
    if (decision.marketType === 'FUTURES' && decision.leverage > RISK_LIMITS.maxLeverage) {
      decision.leverage = RISK_LIMITS.maxLeverage;
      riskCheck.notes.push(`杠杆已由硬风控强制限制为 ${RISK_LIMITS.maxLeverage}x`);
    }
    if (decision.action === 'LONG' && data.fundingRate > RISK_LIMITS.maxFundingRateAbs) {
      riskCheck.passed = false;
      riskCheck.notes.push(`资金费率过高(${(data.fundingRate * 100).toFixed(3)}%)，一票否决追多`);
    }
    if (decision.action === 'SHORT' && data.fundingRate < -RISK_LIMITS.maxFundingRateAbs) {
      riskCheck.passed = false;
      riskCheck.notes.push(`负费率过深(${(data.fundingRate * 100).toFixed(3)}%)，一票否决追空`);
    }
  }

  // Step 5: 若通过硬风控且开启模拟执行，则记录到多AI模拟盘账本
  let execResult = '观望 / 风控拦截，未开仓';
  if (autoPaperExecute && decision.action !== 'HOLD' && riskCheck.passed) {
    const ledger = loadMultiLedger();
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
        reason: decision.reason,
        openedAt: new Date().toISOString()
      });
      saveMultiLedger(ledger);
      execResult = `✅ 已自动模拟开仓 (${decision.marketType} ${decision.action} ${lev}x, 保证金 $${marginUsd.toFixed(0)})`;
    }
  }

  return {
    data,
    techView,
    futuresView,
    bullCase,
    bearCase,
    decision,
    riskCheck,
    execResult
  };
}
