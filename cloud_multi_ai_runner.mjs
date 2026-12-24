/**
 * GitHub Actions 云端每 30 分钟自动运行器：
 * 1. 自动检查并结算现有持仓的止盈 (+1.8%) / 止损 (-0.9%)
 * 2. Layer 0 免费扫描币安现货 + 合约 + 聪明钱数据，触发信号后调用 6-Agent 多 AI 协同自动模拟开仓
 * 3. 发现情况与开仓静默记录到 multi_ai_ledger.json（不打扰 Telegram）
 * 4. 每天固定时间汇总当日交易情况，发送 1 次每日总结到 Telegram
 */

import fs from 'fs';
import path from 'path';
import {
  RISK_LIMITS,
  fetchBinanceSpotAndFuturesData,
  loadMultiLedger,
  runMultiAiPipeline,
  saveMultiLedger
} from './multi_ai_system.mjs';

// 加载本地 .env（云端 GitHub Actions 直接用 Secrets 环境变量）
const envPath = path.resolve(process.cwd(), '.env');
if (fs.existsSync(envPath)) {
  for (const line of fs.readFileSync(envPath, 'utf-8').split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const eq = t.indexOf('=');
    if (eq > 0 && !process.env[t.slice(0, eq).trim()]) {
      process.env[t.slice(0, eq).trim()] = t.slice(eq + 1).trim();
    }
  }
}

const SYMBOLS = ['BTCUSDT', 'ETHUSDT', 'ZECUSDT', 'HYPERUSDT'];
const AI_COOLDOWN_MS = 30 * 60 * 1000; // 同币种 AI 研判冷却 30 分钟，保障 10m 频率下不超免费每日额度

async function sendTelegram(text) {
  const token = process.env.TELEGRAM_BOT_TOKEN || '';
  const chatId = process.env.TELEGRAM_CHAT_ID || '';
  if (!token || !chatId) {
    console.log('[Telegram Dry-Run]\n' + text.replace(/<[^>]+>/g, ''));
    return false;
  }
  const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      chat_id: chatId,
      text,
      parse_mode: 'HTML',
      disable_web_page_preview: true
    })
  });
  const json = await res.json();
  return !!json.ok;
}

function getBeijingTimeParts() {
  const now = new Date();
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    hour12: false
  });
  const parts = Object.fromEntries(fmt.formatToParts(now).map(p => [p.type, p.value]));
  return {
    dateStr: `${parts.year}-${parts.month}-${parts.day}`,
    hour: parseInt(parts.hour, 10)
  };
}

async function checkOpenPositionsTpSl(ledger) {
  const remaining = [];
  for (const pos of ledger.positions) {
    try {
      const snap = await fetchBinanceSpotAndFuturesData(pos.symbol);
      const price = snap.spotPrice;
      const rawPct = pos.action === 'SHORT'
        ? ((pos.entryPrice - price) / pos.entryPrice) * 100
        : ((price - pos.entryPrice) / pos.entryPrice) * 100;
      const roePct = rawPct * (pos.leverage || 1);

      const tp = pos.tpPct || RISK_LIMITS.defaultTpPct;
      const sl = pos.slPct || RISK_LIMITS.defaultSlPct;

      if (rawPct >= tp || rawPct <= sl) {
        const pnlUsdt = (pos.marginUsd * roePct) / 100;
        ledger.cashUsdt += pos.marginUsd + pnlUsdt;
        ledger.stats.totalTrades += 1;
        ledger.stats.realizedPnlUsdt += pnlUsdt;
        if (pnlUsdt >= 0) ledger.stats.wins += 1;
        else ledger.stats.losses += 1;

        ledger.history.unshift({
          ...pos,
          exitPrice: price,
          pnlUsdt,
          roePct,
          closeType: rawPct >= tp ? 'TAKE_PROFIT' : 'STOP_LOSS',
          closedAt: new Date().toISOString()
        });
        console.log(`✅ 平仓 ${pos.symbol} (${pos.marketType} ${pos.action} ${pos.leverage}x): ${pnlUsdt >= 0 ? '+' : ''}$${pnlUsdt.toFixed(2)}`);
      } else {
        remaining.push({ ...pos, lastPrice: price, unrealizedPnlUsdt: (pos.marginUsd * roePct) / 100 });
      }
    } catch (e) {
      console.error(`检查持仓 ${pos.symbol} 失败:`, e.message);
      remaining.push(pos);
    }
  }
  ledger.positions = remaining;
}

async function main() {
  const forceSummary = process.argv.includes('--force-summary');
  const { dateStr, hour } = getBeijingTimeParts();
  console.log(`🕒 [${dateStr} ${hour}:xx UTC+8] 开始执行云端 30 分钟多 AI 协同巡检...`);

  const ledger = loadMultiLedger();

  // 1. 先结算现有持仓的止盈止损
  await checkOpenPositionsTpSl(ledger);
  saveMultiLedger(ledger);

  // 2. Layer 0 免费扫描，符合条件且不在冷却期才唤醒 6-Agent（静默执行，不发 Telegram）
  if (!ledger.lastAiAnalyzedAt) ledger.lastAiAnalyzedAt = {};
  for (const sym of SYMBOLS) {
    const currentLedger = loadMultiLedger();
    if (!currentLedger.lastAiAnalyzedAt) currentLedger.lastAiAnalyzedAt = {};
    if (currentLedger.positions.length >= RISK_LIMITS.maxOpenPositions) break;
    if (currentLedger.positions.some(p => p.symbol === sym)) continue;

    const lastRunTs = currentLedger.lastAiAnalyzedAt[sym] || 0;
    if (Date.now() - lastRunTs < AI_COOLDOWN_MS) {
      console.log(`⏳ [${sym}] AI 冷却中（每 30 分钟最多研判 1 次），跳过 AI 调用。`);
      continue;
    }

    try {
      const snap = await fetchBinanceSpotAndFuturesData(sym);
      const shouldWakeAi =
        Math.abs(snap.devMa20Pct) >= 0.5 ||
        snap.smartMoneyLongShortRatio >= 1.45 ||
        snap.smartMoneyLongShortRatio <= 0.70 ||
        Math.abs(snap.fundingRate) >= 0.0002;

      if (!shouldWakeAi) {
        console.log(`ℹ️ [${sym}] 行情平稳 (MA20偏离 ${snap.devMa20Pct.toFixed(2)}%, 大户多空比 ${snap.smartMoneyLongShortRatio.toFixed(2)})，Layer 0 跳过 AI 调用。`);
        continue;
      }

      console.log(`🧠 [${sym}] 触发筛选条件，唤醒 6-Agent 多 AI 协同研判...`);
      const res = await runMultiAiPipeline(sym, true);
      const updated = loadMultiLedger();
      if (!updated.lastAiAnalyzedAt) updated.lastAiAnalyzedAt = {};
      updated.lastAiAnalyzedAt[sym] = Date.now();
      saveMultiLedger(updated);
      console.log(`   👉 决策: ${res.decision.marketType} ${res.decision.action} ${res.decision.leverage}x (${res.decision.confidence}%) | ${res.execResult}`);
      // 免费版 Gemini API 限制 15 RPM，每个币种消耗 6 次请求，间隔 26 秒防止触碰每分钟限流
      await new Promise(r => setTimeout(r, 26000));
    } catch (e) {
      console.error(`扫描 ${sym} 异常:`, e.message);
    }
  }

  // 3. 每天总结一次交易情况并发送到 Telegram（每天只要日期变化或到了20点且当天未发，必发1次，防止云端调度延迟漏发）
  const finalLedger = loadMultiLedger();
  const shouldSendDaily = forceSummary || (finalLedger.lastDailySummaryDate !== dateStr && hour >= 8);

  if (shouldSendDaily) {
    const unrealizedTotal = finalLedger.positions.reduce((s, p) => s + (p.unrealizedPnlUsdt || 0), 0);
    const marginLocked = finalLedger.positions.reduce((s, p) => s + (p.marginUsd || 0), 0);
    const totalEquity = finalLedger.cashUsdt + marginLocked + unrealizedTotal;
    const totalRetPct = ((totalEquity - finalLedger.initialBalanceUsdt) / finalLedger.initialBalanceUsdt) * 100;
    const winRate = finalLedger.stats.totalTrades > 0
      ? ((finalLedger.stats.wins / finalLedger.stats.totalTrades) * 100).toFixed(1)
      : '0.0';

    const todayTrades = finalLedger.history.filter(t => t.closedAt && t.closedAt.startsWith(dateStr));
    const posLines = finalLedger.positions.map(p =>
      `• <code>${p.symbol}</code> (${p.marketType} ${p.action} ${p.leverage}x) | 开仓 $${p.entryPrice.toLocaleString()} | 浮盈 ${(p.unrealizedPnlUsdt || 0) >= 0 ? '+' : ''}$${(p.unrealizedPnlUsdt || 0).toFixed(2)}`
    );

    const summaryMsg =
`📊 <b>【多AI协同交易系统 · 每日总结报告】</b>
📅 日期: <code>${dateStr}</code> (UTC+8)

💎 <b>模拟盘总权益</b>: <b>$${totalEquity.toFixed(2)} USDT</b> (${totalRetPct >= 0 ? '+' : ''}${totalRetPct.toFixed(2)}%)
💵 <b>可用余额</b>: $${finalLedger.cashUsdt.toFixed(2)} | <b>占用保证金</b>: $${marginLocked.toFixed(2)}
📈 <b>累计已实现盈亏</b>: <b>${finalLedger.stats.realizedPnlUsdt >= 0 ? '+' : ''}$${finalLedger.stats.realizedPnlUsdt.toFixed(2)}</b>
🏆 <b>总胜率</b>: <b>${winRate}%</b> (${finalLedger.stats.wins}胜 / ${finalLedger.stats.losses}负)
📝 <b>今日平仓笔数</b>: ${todayTrades.length} 笔

📦 <b>当前持仓 (${finalLedger.positions.length}/${RISK_LIMITS.maxOpenPositions})</b>:
${posLines.length ? posLines.join('\n') : '<i>当前空仓等待下一个高胜率信号</i>'}`;

    const sent = await sendTelegram(summaryMsg);
    if (sent) {
      finalLedger.lastDailySummaryDate = dateStr;
      saveMultiLedger(finalLedger);
      console.log('📨 每日交易总结已发送至 Telegram！');
    }
  } else {
    console.log('ℹ️ 本轮巡检完成（静默记录，未到每日总结推送时间）。');
  }
}

main().catch(err => {
  console.error('Runner fatal error:', err);
  process.exit(1);
});
