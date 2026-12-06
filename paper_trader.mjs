/**
 * 1,000 USDT 模拟盘账本 + 自动止盈止损 + Gemini AI 共振交易引擎
 * 策略：短线均值回归与动量突破 + Gemini 3.5 Flash-Lite 过滤 + 自动止盈(+1.2%) / 止损(-0.8%)
 */

import fs from 'fs';
import path from 'path';
import { GoogleGenAI } from '@google/genai';
import { fetchBinanceMarketSnapshot, loadTraderConfig } from './gemini_trader.mjs';

const LEDGER_PATH = path.resolve(process.cwd(), 'paper_ledger.json');

const STRATEGY_PARAMS = {
  orderSizeUsdt: 200,      // 单笔开仓金额 ($200)
  maxOpenPositions: 3,     // 最多同时持有 3 个币种
  takeProfitPct: 1.2,      // 自动止盈 +1.2%
  stopLossPct: -0.8,       // 自动止损 -0.8%
  minAiConfidence: 65,     // Gemini 最低置信度门槛
  aiCooldownMs: 5 * 60 * 1000 // 单币种 AI 研判冷却 5 分钟（省 Token）
};

export function loadLedger() {
  if (!fs.existsSync(LEDGER_PATH)) {
    const init = {
      initialBalanceUsdt: 1000,
      cashUsdt: 1000,
      positions: {},
      trades: [],
      stats: { totalTrades: 0, wins: 0, losses: 0, realizedPnlUsdt: 0 }
    };
    saveLedger(init);
    return init;
  }
  return JSON.parse(fs.readFileSync(LEDGER_PATH, 'utf-8'));
}

export function saveLedger(ledger) {
  fs.writeFileSync(LEDGER_PATH, JSON.stringify(ledger, null, 2) + '\n', 'utf-8');
}

function calcSma(values) {
  if (!values.length) return 0;
  return values.reduce((a, b) => a + b, 0) / values.length;
}

async function askGeminiStrategy(snap, ma12, devPct, triggerReason) {
  const apiKey = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY;
  if (!apiKey) return null;

  const cfg = loadTraderConfig();
  const ai = new GoogleGenAI({ apiKey });
  const prompt = `你是加密货币短线量化策略风控官。请评估是否执行这笔模拟盘买入交易。
交易对: ${snap.symbol}
当前价格: $${snap.price}
1小时均线(MA12, 5m): $${ma12.toFixed(2)} (偏离度: ${devPct.toFixed(2)}%)
5m涨跌幅: ${snap.change5m.toFixed(2)}% | 15m涨跌幅: ${snap.change15m.toFixed(2)}% | 24h涨跌幅: ${snap.change24h.toFixed(2)}%
技术触发信号: ${triggerReason}
止盈止损规则: 固定止盈 +${STRATEGY_PARAMS.takeProfitPct}%, 固定止损 ${STRATEGY_PARAMS.stopLossPct}%

请严格返回 JSON:
- action: "BUY" 或 "SKIP"
- confidence: 0 到 100 整数
- reason: 不超过50字的中文理由`;

  const response = await ai.models.generateContent({
    model: cfg.geminiModel || 'gemini-3.5-flash-lite',
    contents: prompt,
    config: { responseMimeType: 'application/json', temperature: 0.2 }
  });
  return JSON.parse(response.text);
}

const lastAiCheck = new Map();

export async function runPaperStrategyTick(sendTelegramFn, chatId) {
  const cfg = loadTraderConfig();
  const ledger = loadLedger();
  let ledgerChanged = false;

  // 1. 先检查所有持仓的【自动止盈 / 自动止损】
  for (const [symbol, pos] of Object.entries(ledger.positions)) {
    try {
      const snap = await fetchBinanceMarketSnapshot(symbol);
      const currentPrice = snap.price;
      const pnlPct = ((currentPrice - pos.entryPrice) / pos.entryPrice) * 100;

      let closeReason = null;
      if (pnlPct >= STRATEGY_PARAMS.takeProfitPct) {
        closeReason = `触发自动止盈 (+${pnlPct.toFixed(2)}% ≥ +${STRATEGY_PARAMS.takeProfitPct}%)`;
      } else if (pnlPct <= STRATEGY_PARAMS.stopLossPct) {
        closeReason = `触发自动止损 (${pnlPct.toFixed(2)}% ≤ ${STRATEGY_PARAMS.stopLossPct}%)`;
      }

      if (closeReason) {
        const exitValue = pos.qty * currentPrice;
        const pnlUsdt = exitValue - pos.costUsdt;
        ledger.cashUsdt += exitValue;
        ledger.stats.totalTrades += 1;
        ledger.stats.realizedPnlUsdt += pnlUsdt;
        if (pnlUsdt >= 0) ledger.stats.wins += 1;
        else ledger.stats.losses += 1;

        ledger.trades.unshift({
          type: pnlUsdt >= 0 ? 'TAKE_PROFIT' : 'STOP_LOSS',
          symbol,
          entryPrice: pos.entryPrice,
          exitPrice: currentPrice,
          qty: pos.qty,
          pnlUsdt,
          pnlPct,
          strategy: pos.strategy,
          reason: closeReason,
          time: new Date().toISOString()
        });
        delete ledger.positions[symbol];
        ledgerChanged = true;

        const emoji = pnlUsdt >= 0 ? '💰' : '🛡️';
        const winRate = ledger.stats.totalTrades > 0
          ? ((ledger.stats.wins / ledger.stats.totalTrades) * 100).toFixed(1)
          : '0.0';

        const msg =
          `${emoji} <b>【模拟盘自动平仓成交】</b>\n\n` +
          `🪙 <b>标的</b>: <code>${symbol}</code>\n` +
          `📌 <b>平仓原因</b>: ${closeReason}\n` +
          `📉 <b>开仓均价</b>: $${pos.entryPrice.toLocaleString()} ➡️ <b>平仓价</b>: $${currentPrice.toLocaleString()}\n` +
          `💵 <b>本单盈亏</b>: <b>${pnlUsdt >= 0 ? '+' : ''}$${pnlUsdt.toFixed(2)} (${pnlPct >= 0 ? '+' : ''}${pnlPct.toFixed(2)}%)</b>\n\n` +
          `📖 <b>交易策略说明</b>: ${pos.strategy}\n` +
          `💼 <b>模拟盘可用余额</b>: <b>$${ledger.cashUsdt.toFixed(2)} USDT</b>\n` +
          `📊 <b>累计已实现盈亏</b>: <b>${ledger.stats.realizedPnlUsdt >= 0 ? '+' : ''}$${ledger.stats.realizedPnlUsdt.toFixed(2)}</b> (胜率 ${winRate}%)`;

        await sendTelegramFn(chatId, msg);
      }
    } catch (_) {}
  }

  // 2. 寻找新开仓机会（若持仓数 < 上限 且 可用资金充足）
  const openCount = Object.keys(ledger.positions).length;
  if (openCount < STRATEGY_PARAMS.maxOpenPositions && ledger.cashUsdt >= STRATEGY_PARAMS.orderSizeUsdt) {
    for (const symbol of cfg.symbols) {
      if (ledger.positions[symbol]) continue;
      if (Object.keys(ledger.positions).length >= STRATEGY_PARAMS.maxOpenPositions) break;

      const prevTs = lastAiCheck.get(symbol) || 0;
      if (Date.now() - prevTs < STRATEGY_PARAMS.aiCooldownMs) continue;

      try {
        const snap = await fetchBinanceMarketSnapshot(symbol);
        const ma12 = calcSma(snap.recent5mCloses);
        const devPct = ma12 > 0 ? ((snap.price - ma12) / ma12) * 100 : 0;

        // 策略信号判定：
        // 信号1（均值回归超跌买点）：价格低于1小时均线 -0.15% 且 5分钟企稳或跌幅收敛
        // 信号2（温和动量突破）：5分钟上涨 >= 0.15% 且站上 MA12
        let strategyName = '';
        let triggerReason = '';

        if (devPct <= -0.15) {
          strategyName = '均值回归低吸策略 (MA12 Mean-Reversion)';
          triggerReason = `现价低于1小时均线(MA12) ${devPct.toFixed(2)}%，触发超跌均值回归买点`;
        } else if (snap.change5m >= 0.15 && devPct > 0) {
          strategyName = '短线动量突破策略 (5m Momentum Breakout)';
          triggerReason = `5分钟放量上涨 +${snap.change5m.toFixed(2)}% 且站稳 MA12 上方`;
        } else {
          continue;
        }

        lastAiCheck.set(symbol, Date.now());
        const aiDecision = await askGeminiStrategy(snap, ma12, devPct, triggerReason);

        if (aiDecision && aiDecision.action === 'BUY' && aiDecision.confidence >= STRATEGY_PARAMS.minAiConfidence) {
          const costUsdt = STRATEGY_PARAMS.orderSizeUsdt;
          const qty = costUsdt / snap.price;
          const tpPrice = snap.price * (1 + STRATEGY_PARAMS.takeProfitPct / 100);
          const slPrice = snap.price * (1 + STRATEGY_PARAMS.stopLossPct / 100);

          ledger.cashUsdt -= costUsdt;
          ledger.positions[symbol] = {
            symbol,
            entryPrice: snap.price,
            qty,
            costUsdt,
            tpPrice,
            slPrice,
            strategy: strategyName,
            aiReason: aiDecision.reason,
            openedAt: new Date().toISOString()
          };
          ledgerChanged = true;

          const msg =
            `🚀 <b>【模拟盘自动开仓成交】</b>\n\n` +
            `🪙 <b>买入标的</b>: <code>${symbol}</code>\n` +
            `💰 <b>成交价格</b>: <b>$${snap.price.toLocaleString()}</b>\n` +
            `📦 <b>成交数量</b>: <code>${qty.toFixed(6)}</code> (投入 <b>$${costUsdt} USDT</b>)\n` +
            `🎯 <b>自动止盈线</b>: <b>$${tpPrice.toFixed(2)}</b> (+${STRATEGY_PARAMS.takeProfitPct}%)\n` +
            `🛡️ <b>自动止损线</b>: <b>$${slPrice.toFixed(2)}</b> (${STRATEGY_PARAMS.stopLossPct}%)\n\n` +
            `📖 <b>交易策略说明</b>:\n` +
            `• <b>策略名称</b>: ${strategyName}\n` +
            `• <b>技术触发</b>: ${triggerReason}\n` +
            `• <b>Gemini AI 确认</b>: 置信度 <b>${aiDecision.confidence}%</b> — ${aiDecision.reason}\n\n` +
            `💼 <b>剩余可用模拟金</b>: <b>$${ledger.cashUsdt.toFixed(2)} USDT</b>`;

          await sendTelegramFn(chatId, msg);
        }
      } catch (_) {}
    }
  }

  if (ledgerChanged) saveLedger(ledger);
}

export async function formatLedgerReport() {
  const ledger = loadLedger();
  let unrealizedTotal = 0;
  const posLines = [];

  for (const [symbol, pos] of Object.entries(ledger.positions)) {
    try {
      const snap = await fetchBinanceMarketSnapshot(symbol);
      const val = pos.qty * snap.price;
      const uPnl = val - pos.costUsdt;
      const uPct = (uPnl / pos.costUsdt) * 100;
      unrealizedTotal += uPnl;
      posLines.push(
        `• <code>${symbol}</code> | 成本 $${pos.entryPrice.toLocaleString()} | 现价 $${snap.price.toLocaleString()}\n` +
        `  盈亏: <b>${uPnl >= 0 ? '+' : ''}$${uPnl.toFixed(2)} (${uPct >= 0 ? '+' : ''}${uPct.toFixed(2)}%)</b>\n` +
        `  止盈 $${pos.tpPrice.toFixed(2)} / 止损 $${pos.slPrice.toFixed(2)}\n` +
        `  策略: <i>${pos.strategy}</i>`
      );
    } catch {
      posLines.push(`• <code>${symbol}</code> | 投入 $${pos.costUsdt}`);
    }
  }

  const totalPosCost = Object.values(ledger.positions).reduce((s, p) => s + p.costUsdt, 0);
  const totalEquity = ledger.cashUsdt + totalPosCost + unrealizedTotal;
  const totalReturnPct = ((totalEquity - ledger.initialBalanceUsdt) / ledger.initialBalanceUsdt) * 100;
  const winRate = ledger.stats.totalTrades > 0
    ? ((ledger.stats.wins / ledger.stats.totalTrades) * 100).toFixed(1)
    : '0.0';

  return (
    `📊 <b>【1,000 U 模拟盘实时账本】</b>\n\n` +
    `💎 <b>账户总权益</b>: <b>$${totalEquity.toFixed(2)} USDT</b> (${totalReturnPct >= 0 ? '+' : ''}${totalReturnPct.toFixed(2)}%)\n` +
    `💵 <b>可用现金</b>: <b>$${ledger.cashUsdt.toFixed(2)} USDT</b>\n` +
    `📈 <b>已实现盈亏</b>: <b>${ledger.stats.realizedPnlUsdt >= 0 ? '+' : ''}$${ledger.stats.realizedPnlUsdt.toFixed(2)}</b> | 胜率: <b>${winRate}%</b> (${ledger.stats.wins}胜/${ledger.stats.losses}负)\n\n` +
    `📦 <b>当前持仓 (${posLines.length}/${STRATEGY_PARAMS.maxOpenPositions})</b>:\n` +
    (posLines.length ? posLines.join('\n') : '<i>当前空仓，正在等待策略信号自动开仓...</i>')
  );
}
