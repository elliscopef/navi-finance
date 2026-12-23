# NAVI 管理台

读取 NAVI MCP、开放 API 和 Sui 主网，按池展示用户量、存款、过去 24 小时活跃地址、大户占比，以及每 24 小时自动刷新的日报。

## 本地运行

```bash
npm start
```

默认地址：http://127.0.0.1:4173

## 公网部署

当前生产地址：https://navi-finance-dun.vercel.app

Vercel 使用仓库里的 `vercel.json` 启动 `server.mjs`。缓存写在 `/tmp`。页面会请求 `/api/warm`，让 24 小时活跃、近 7 日日报和存款者扫描在函数时限内跑完。每天 UTC 12:00 还会再跑一次预热。

也可以接到 Render，使用仓库里的 `render.yaml`：

- Build Command: `npm install`
- Start Command: `npm start`
- 环境变量 `HOST=0.0.0.0`

服务会监听平台提供的 `PORT`。
