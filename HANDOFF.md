# 项目交接说明书 (HANDOFF.md)

> 本文件用于在切换 AI 助手（如 Grok Build、Antigravity 新对话、Cursor 等）时，快速恢复完整上下文与开发规范。

---

## 1. 项目概览
- **仓库地址**：`https://github.com/xzh12345688/binance-agent-telegram-bot` (Public 公开仓库，主分支 `main`)
- **本地路径**：`C:\Users\asus\.gemini\antigravity\scratch\binance-agent-telegram-bot`
- **核心目标**：基于 **币安现货 + U本位合约** 的 **6-Agent 混合多 AI 协同自动模拟交易系统**，通过 GitHub Actions 云端定时运行，并将每日交易总结推送至用户的 Telegram。
- **用户偏好与硬性约束**：
  1. **已取消** Lumen 监控与币安 Agent ID 内盘雷达（相关 workflow 已删除）。
  2. **静默交易**：平时发现信号或自动模拟开/平仓时，只记录到 `multi_ai_ledger.json`，**不要**向 Telegram 发送交易提醒。
  3. **每日总结**：每天北京时间 `23:50 ~ 23:59`（当日最后一轮，由 `lastDailySummaryDate` 防重）向 Telegram 发送当日交易总结报告。
  4. **安全底线**：绝不向公开仓库提交任何 `.env`、API Key 或私钥。所有敏感密钥仅存放在本地 `.env` 和 GitHub Encrypted Secrets（`TELEGRAM_BOT_TOKEN`、`TELEGRAM_CHAT_ID`、`GEMINI_API_KEY`）。

---

## 2. 当前系统架构与核心文件

| 文件名 | 作用说明 |
| :--- | :--- |
| `multi_ai_system.mjs` | **6-Agent 协同核心引擎（精简为 3 次结构化调用 + 多模型免费接力）**：<br>1. **Layer 0**（$0 成本）：优先从 `data-api.binance.vision` 拉取现货行情与 MA20（`VVVUSDT` 等仅合约币种自动用 OKX 现货兜底）；合约费率/OI/聪明钱大户多空比优先读 `fapi.binance.com`，美区屏蔽时自动切换 **OKX 全球公开合约 API**。<br>2. **第 1 次调用**：3 位专家联合分析（Technical & Quant + Futures Microstructure + Smart Money）。<br>3. **第 2 次调用**：Bull vs Bear 多空对抗辩论。<br>4. **第 3 次调用 + 硬风控**：Portfolio Manager 输出决策，Deterministic Risk Guard 代码级拦截（置信度 `<70%` 拦截、合约杠杆硬锁 `≤3x`、资金费率极端值一票否决、**防追高/追空拦截**：做多偏离 `MA20 > +1.2%` 禁追多，做空偏离 `MA20 < -1.2%` 禁追空）。<br>5. **多模型自动接力（纯 Gemini 3.x 高质量梯队）**：按 `gemini-3.5-flash-lite` → `gemini-3.1-flash-lite` → `gemini-3.8-flash` → `gemini-3.7-flash` → `gemini-3.6-flash` → `gemini-3.5-flash` 顺序自动切换，遇 429/503 无缝降级。 |
| `cloud_multi_ai_runner.mjs` | **GitHub Actions 云端定时入口**：<br>• 监控币种（动态前 50 个）：必含用户核心 14 币（`BTC, ETH, ZEC, AR, AAVE, NEAR, HYPE, VVV, INJ, UNI, ENA, TAO, LTC, LINK`）+ 按币安 24h 成交额动态补齐至 **Top 50 高流动性币种**（自动剔除稳定币与股票代币）。<br>• 先检查持仓止盈（`+3.0%`）/ 止损（`-1.5%`），盈亏比 `2:1`。<br>• Layer 0 免费并发扫完 50 个币后按异动得分排序，**每轮优中选优只唤醒 Top 2** 进入 6-Agent 研判（单币种冷却 `60 分钟`，调用间隔 `26 秒` 适配 Gemini 免费版 `15 RPM` 限制）。<br>• 每日汇总推送到 Telegram。 |
| `.github/workflows/multi_ai_trader.yml` | **云端调度工作流**：配置 `cron: '*/10 * * * *'`（受 GitHub 免费公共队列调度影响，实际约每 1~5 小时触发一轮），带 `contents: write` 权限自动将 `multi_ai_ledger.json` commit 回 `main`。 |
| `multi_ai_ledger.json` | **1,000 USDT 模拟盘账本**：持久化保存现金余额、当前持仓、历史平仓、胜率、`lastDailySummaryDate` 及 `lastAiAnalyzedAt`。 |
| `bot_daemon.mjs` / `paper_trader.mjs` / `gemini_trader.mjs` | 本地交互守护进程及早期本地单 AI 模块（仅本机开机运行 `node bot_daemon.mjs` 时生效，支持 Telegram `/multi`、`/pnl`、`/ai`、`/price` 指令）。 |

---

## 3. 技术环境与 API 关键说明
- **AI 模型**：`gemini-3.5-flash-lite`（通过官方 `@google/genai` SDK 调用）。
- **Gemini 配额注意**：Google AI Studio Free Tier 限制为 **15 RPM**，每个币种 6-Agent 流水线需 6 次并发请求，因此在 `cloud_multi_ai_runner.mjs` 中设置了 `26 秒` 间隔防止触发 `429 RESOURCE_EXHAUSTED`。
- **用户相关非敏感标识**：
  - 币安 Agentic Wallet 地址（仅供后续如需实盘参考）：`0x44dB9398802AC1B214F070f55Bfcc40F944C575F`（绑定 `germany.ai`）
  - 通知机器人：`@Binancereminder111_bot`

---

## 4. 给接手 AI（如 Grok Build）的操作提示
1. 修改策略、风控参数或监控币种列表后，请务必在推送前执行 `node --check cloud_multi_ai_runner.mjs multi_ai_system.mjs`。
2. 确保修改不破坏 `data-api.binance.vision` + OKX fallback 逻辑（否则 GitHub Actions 美区 Runner 会因 `api.binance.com` 451 地区屏蔽而获取不到行情）。
3. 将改动 `git push origin main` 后，可使用 `gh workflow run multi_ai_trader.yml` 验证云端运行日志。
