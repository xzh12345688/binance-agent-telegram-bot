/**
 * 币安现货价格提醒检查器 (BTC $35,000 等)
 * 支持独立单次运行 (`node price_watcher.mjs --once`) 或被 bot_daemon.mjs 周期调用
 */

import fs from 'fs';
import path from 'path';

const ALERTS_FILE = path.resolve(process.cwd(), 'price_alerts.json');

export async function fetchSpotPrice(symbol) {
  const res = await fetch(`https://api.binance.com/api/v3/ticker/price?symbol=${symbol}`, {
    signal: AbortSignal.timeout(5000)
  });
  const data = await res.json();
  if (!data || !data.price) throw new Error(`Failed to fetch price for ${symbol}`);
  return parseFloat(data.price);
}

export function loadAlerts() {
  if (!fs.existsSync(ALERTS_FILE)) return [];
  try {
    return JSON.parse(fs.readFileSync(ALERTS_FILE, 'utf-8'));
  } catch {
    return [];
  }
}

export function saveAlerts(alerts) {
  fs.writeFileSync(ALERTS_FILE, JSON.stringify(alerts, null, 2) + '\n', 'utf-8');
}

export async function checkPriceAlerts(sendTelegramFn, chatId) {
  const alerts = loadAlerts();
  if (alerts.length === 0) return;

  let changed = false;
  for (const alert of alerts) {
    if (alert.triggered) continue;
    try {
      const price = await fetchSpotPrice(alert.symbol);
      const hit =
        (alert.direction === 'below' && price <= alert.targetPrice) ||
        (alert.direction === 'above' && price >= alert.targetPrice);

      if (hit) {
        alert.triggered = true;
        alert.triggeredAt = new Date().toISOString();
        alert.triggeredPrice = price;
        changed = true;

        const dirText = alert.direction === 'below' ? '跌破 / 触及' : '突破 / 触及';
        const msg =
          `🚨 <b>【价格提醒触发！】</b> 🚨\n\n` +
          `🪙 <b>交易对</b>: <code>${alert.symbol}</code>\n` +
          `🎯 <b>目标价格</b>: <b>$${alert.targetPrice.toLocaleString()}</b> (${dirText})\n` +
          `💰 <b>当前最新价</b>: <b>$${price.toLocaleString()}</b>\n` +
          `🕒 <b>触发时间</b>: <code>${new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })}</code>`;

        await sendTelegramFn(chatId, msg);
      }
    } catch (e) {
      console.error(`Price check error (${alert.symbol}):`, e.message);
    }
  }

  if (changed) saveAlerts(alerts);
}

// 支持独立命令行运行: node price_watcher.mjs --once
if (process.argv.includes('--once')) {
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
  const token = process.env.TELEGRAM_BOT_TOKEN || '';
  const chatId = process.env.TELEGRAM_CHAT_ID || '';
  const sendFn = async (id, text) => {
    if (!token || !id) {
      console.log(text.replace(/<[^>]+>/g, ''));
      return;
    }
    await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: id, text, parse_mode: 'HTML', disable_web_page_preview: true })
    });
  };
  checkPriceAlerts(sendFn, chatId).then(() => console.log('✅ Price alert check done.'));
}
