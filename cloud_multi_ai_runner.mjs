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
  beijingDateOf,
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

const CORE_SYMBOLS = [
  'BTCUSDT', 'ETHUSDT', 'ZECUSDT', 'ARUSDT', 'AAVEUSDT',
  'NEARUSDT', 'HYPEUSDT', 'VVVUSDT', 'INJUSDT', 'UNIUSDT',
  'ENAUSDT', 'TAOUSDT', 'LTCUSDT', 'LINKUSDT'
];
const EXCLUDED_SYMBOLS = new Set([
  'USDCUSDT', 'FDUSDUSDT', 'TUSDUSDT', 'USDPUSDT', 'BUSDUSDT', 'DAIUSDT',
  'USD1USDT', 'UUSDT', 'EURUSDT', 'AEURUSDT', 'EURIUSDT', 'PAXGUSDT',
  'XAUTUSDT', 'XUSDUSDT', 'RLUSDUSDT', 'BFUSDUSDT'
]);
const TARGET_SCAN_COUNT = 50;          // 动态扫描前 50 个币安高流动性币种
const AI_COOLDOWN_MS = 60 * 60 * 1000; // 同币种 AI 研判冷却 60 分钟
const MAX_AI_PER_ROUND = 2;            // 优中选优：每轮最多只唤醒异动最显著的 Top 2 币种

async function getTop50HighLiquiditySymbols() {
  try {
    const all = await fetch('https://data-api.binance.vision/api/v3/ticker/24hr', { signal: AbortSignal.timeout(8000) }).then(r => r.json());
    if (!Array.isArray(all)) return CORE_SYMBOLS;
    const sorted = all
      .filter(t =>
        t.symbol.endsWith('USDT') &&
        !EXCLUDED_SYMBOLS.has(t.symbol) &&
        !/(UPUSDT|DOWNUSDT|BEARUSDT|BULLUSDT)$/.test(t.symbol) &&
        !/^(NVDA|SOXL|SOXS|MSTR|SPCX|SNDK|ANT)BUSDT$/.test(t.symbol) &&
        parseFloat(t.lastPrice) > 0 &&
        parseFloat(t.quoteVolume) >= 1_000_000
      )
      .sort((a, b) => parseFloat(b.quoteVolume) - parseFloat(a.quoteVolume));

    const set = new Set(CORE_SYMBOLS);
    for (const t of sorted) {
      if (set.size >= TARGET_SCAN_COUNT) break;
      set.add(t.symbol);
    }
    return Array.from(set);
  } catch {
    return CORE_SYMBOLS;
  }
}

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
    minute: '2-digit',
    hour12: false
  });
  const parts = Object.fromEntries(fmt.formatToParts(now).map(p => [p.type, p.value]));
  return {
    dateStr: `${parts.year}-${parts.month}-${parts.day}`,
    hour: parseInt(parts.hour, 10),
    minute: parseInt(parts.minute, 10)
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
  const { dateStr, hour, minute } = getBeijingTimeParts();
  console.log(`🕒 [${dateStr} ${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')} UTC+8] 开始执行云端多 AI 协同巡检...`);

  const ledger = loadMultiLedger();

  // 1. 先结算现有持仓的止盈止损
  await checkOpenPositionsTpSl(ledger);
  saveMultiLedger(ledger);

  // 2. Layer 0 免费扫描前 50 个高流动性币种（批量并发提速），筛选异动候选并仅研判 Top 2
  if (!ledger.lastAiAnalyzedAt) ledger.lastAiAnalyzedAt = {};
  const currentLedger = loadMultiLedger();
  if (!currentLedger.lastAiAnalyzedAt) currentLedger.lastAiAnalyzedAt = {};

  if (currentLedger.positions.length < RISK_LIMITS.maxOpenPositions) {
    const symbols = await getTop50HighLiquiditySymbols();
    const toScan = symbols.filter(sym => {
      if (currentLedger.positions.some(p => p.symbol === sym)) return false;
      const lastRunTs = currentLedger.lastAiAnalyzedAt[sym] || 0;
      return Date.now() - lastRunTs >= AI_COOLDOWN_MS;
    });

    const candidates = [];
    // 分批并发扫描（每批 10 个，5 批约 2 秒完成全市场 50 币扫描）
    for (let i = 0; i < toScan.length; i += 10) {
      const batch = toScan.slice(i, i + 10);
      await Promise.all(batch.map(async sym => {
        try {
          const snap = await fetchBinanceSpotAndFuturesData(sym);
          const isTriggered =
            Math.abs(snap.devMa20Pct) >= 0.5 ||
            snap.smartMoneyLongShortRatio >= 1.45 ||
            snap.smartMoneyLongShortRatio <= 0.70 ||
            Math.abs(snap.fundingRate) >= 0.0002;

          if (!isTriggered) return;

          const isOverextendedHigh = snap.devMa20Pct > RISK_LIMITS.maxChaseLongPct && snap.smartMoneyLongShortRatio >= 0.85;
          const isOverextendedLow = snap.devMa20Pct < RISK_LIMITS.maxChaseShortPct && snap.smartMoneyLongShortRatio <= 1.25;
          if (isOverextendedHigh || isOverextendedLow) return;

          const score =
            Math.abs(snap.devMa20Pct) +
            Math.abs(snap.smartMoneyLongShortRatio - 1) * 1.5 +
            Math.abs(snap.fundingRate) * 2000;

          candidates.push({ sym, snap, score });
        } catch (_) {}
      }));
    }

    candidates.sort((a, b) => b.score - a.score);
    const topCandidates = candidates.slice(0, MAX_AI_PER_ROUND);
    console.log(`🔍 Layer 0 扫描前 ${symbols.length} 高流动性币完成：${candidates.length} 个达标，优中选优取 Top ${topCandidates.length}: [${topCandidates.map(c => `${c.sym}(${c.score.toFixed(2)})`).join(', ')}]`);

    for (let i = 0; i < topCandidates.length; i++) {
      const { sym } = topCandidates[i];
      const latestLedger = loadMultiLedger();
      if (latestLedger.positions.length >= RISK_LIMITS.maxOpenPositions) break;

      try {
        console.log(`🧠 [${sym}] 唤醒 6-Agent 多 AI 协同研判...`);
        const res = await runMultiAiPipeline(sym, true);
        const updated = loadMultiLedger();
        if (!updated.lastAiAnalyzedAt) updated.lastAiAnalyzedAt = {};
        updated.lastAiAnalyzedAt[sym] = Date.now();
        saveMultiLedger(updated);
        console.log(`   👉 决策: ${res.decision.marketType} ${res.decision.action} ${res.decision.leverage}x (${res.decision.confidence}%) | ${res.execResult}`);
        // 精简为 3 次调用后，2 个币共 6 次请求；间隔 15 秒足够避开 15 RPM
        if (i < topCandidates.length - 1) {
          await new Promise(r => setTimeout(r, 15000));
        }
      } catch (e) {
        console.error(`研判 ${sym} 异常:`, e.message);
      }
    }
  }

  // 3. 每天北京时间 23:50~23:59 窗口（当日最后一轮）发送今日交易总结到 Telegram
  const finalLedger = loadMultiLedger();
  const shouldSendDaily = forceSummary || (finalLedger.lastDailySummaryDate !== dateStr && hour === 23 && minute >= 50);

  if (shouldSendDaily) {
    const unrealizedTotal = finalLedger.positions.reduce((s, p) => s + (p.unrealizedPnlUsdt || 0), 0);
    const marginLocked = finalLedger.positions.reduce((s, p) => s + (p.marginUsd || 0), 0);
    const totalEquity = finalLedger.cashUsdt + marginLocked + unrealizedTotal;
    const totalRetPct = ((totalEquity - finalLedger.initialBalanceUsdt) / finalLedger.initialBalanceUsdt) * 100;
    const winRate = finalLedger.stats.totalTrades > 0
      ? ((finalLedger.stats.wins / finalLedger.stats.totalTrades) * 100).toFixed(1)
      : '0.0';

    const todayTrades = (finalLedger.history || []).filter(t => t.closedAt && beijingDateOf(t.closedAt) === dateStr);
    const todayDecisions = (finalLedger.recentDecisions || []).filter(d => d.at && beijingDateOf(d.at) === dateStr);
    const posLines = finalLedger.positions.map(p =>
      `• <code>${p.symbol}</code> (${p.marketType} ${p.action} ${p.leverage}x) | 开仓 $${p.entryPrice.toLocaleString()} | 浮盈 ${(p.unrealizedPnlUsdt || 0) >= 0 ? '+' : ''}$${(p.unrealizedPnlUsdt || 0).toFixed(2)}`
    );
    const decisionLines = todayDecisions.slice(0, 8).map(d =>
      `• <code>${d.symbol}</code> ${d.marketType} ${d.action} ${d.confidence}% — ${d.execResult}`
    );

    const summaryMsg =
`📊 <b>【多AI协同交易系统 · 每日总结报告】</b>
📅 日期: <code>${dateStr}</code> (UTC+8)

💎 <b>模拟盘总权益</b>: <b>$${totalEquity.toFixed(2)} USDT</b> (${totalRetPct >= 0 ? '+' : ''}${totalRetPct.toFixed(2)}%)
💵 <b>可用余额</b>: $${finalLedger.cashUsdt.toFixed(2)} | <b>占用保证金</b>: $${marginLocked.toFixed(2)}
📈 <b>累计已实现盈亏</b>: <b>${finalLedger.stats.realizedPnlUsdt >= 0 ? '+' : ''}$${finalLedger.stats.realizedPnlUsdt.toFixed(2)}</b>
🏆 <b>总胜率</b>: <b>${winRate}%</b> (${finalLedger.stats.wins}胜 / ${finalLedger.stats.losses}负)
📝 <b>今日平仓笔数</b>: ${todayTrades.length} 笔 | <b>今日研判</b>: ${todayDecisions.length} 次

📦 <b>当前持仓 (${finalLedger.positions.length}/${RISK_LIMITS.maxOpenPositions})</b>:
${posLines.length ? posLines.join('\n') : '<i>当前空仓等待下一个高胜率信号</i>'}

🧠 <b>今日 6-Agent 研判</b>:
${decisionLines.length ? decisionLines.join('\n') : '<i>今日 Layer 0 未唤醒 AI（行情未达筛选阈值）</i>'}`;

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
