# 币安 Agent ID 专属内盘 7x24h 自动化盯盘小秘书 🤖

基于 GitHub Actions 的全天候云端雷达，无需本地电脑开机，每 4 小时自动扫描 Four.meme 的 Agent ID 专属内盘（`openfour.meme.AgentIdExclusive`），并将新发射、高进度冲线项目推送到你的 Telegram。

---

## 🚀 极速部署指南（只需 3 分钟）

### 第一步：获取 Telegram 机器人配置（1分钟）

1. 在 Telegram 搜索并打开 **`@BotFather`**，发送 `/newbot`；
2. 按照提示输入机器人名称（例如 `MyAgentRadarBot`）和用户名，创建成功后会给你一段 **Token**（例如：`7123456789:AAH...`），保存下来即为 `TELEGRAM_BOT_TOKEN`。
3. 给你的新机器人发送任意一条消息（例如发送 `/start`）。
4. 在 Telegram 搜索并打开 **`@userinfobot`**，它会立即回复你的数字 **Id**（例如：`123456789`），保存下来即为 `TELEGRAM_CHAT_ID`。

---

### 第二步：上传到你的 GitHub（1分钟）

1. 打开 [GitHub](https://github.com) 并新建一个私有仓库（Private Repository），名称随意（例如 `binance-radar`）；
2. 把本项目的所有文件上传到该仓库中：
   - `monitor.mjs`
   - `package.json`
   - `.github/workflows/monitor.yml`

---

### 第三步：填入两项安全密钥（1分钟）

1. 进入你新建的 GitHub 仓库页面，点击顶部 **Settings** → 左侧 **Secrets and variables** → **Actions**；
2. 点击 **New repository secret** 按钮，分别添加以下两个密钥：
   - **`TELEGRAM_BOT_TOKEN`**：填入第一步获取的 Bot Token
   - **`TELEGRAM_CHAT_ID`**：填入第一步获取的数字 Chat ID

---

## 🎯 测试与运行

1. 点击仓库顶部的 **Actions** 标签页；
2. 在左侧选择 **7x24h Binance Agent ID Radar** 工作流，点击右侧的 **Run workflow** 按钮立即手动触发测试；
3. 检查你的 Telegram，你的机器人小秘书将立刻给你发来第一份实时链上内盘异动简报！
4. 之后无需任何操作，GitHub Actions 将全天候每 4 小时在云端自动运行并向你推送更新。
