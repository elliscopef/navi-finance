# NAVI 管理台

读取 NAVI MCP、开放 API 和 Sui 主网，按池展示用户量、存款、过去 24 小时活跃地址、大户占比，以及每 24 小时自动刷新的日报。

## 本地运行

```bash
npm start
```

默认地址：http://127.0.0.1:4173

## 公网部署

这是一个需要常驻 Node 进程的服务。把仓库接到 Render 后，使用仓库里的 `render.yaml`：

- Build Command: `npm install`
- Start Command: `npm start`
- 环境变量 `HOST=0.0.0.0`

服务会监听平台提供的 `PORT`。
