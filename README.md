# 德州扑克（联机 + AI 对战）

局域网房间码联机 + 大模型机器人对战的无限制德州扑克。单仓库（pnpm workspace），全 TypeScript。

## 结构

- `packages/engine` — 纯规则引擎（零依赖、无 IO）：发牌、下注轮、边池、牌型评估、牌力快速评估（Monte Carlo）
- `packages/protocol` — 客户端/服务端共享的协议类型
- `apps/server` — Node 服务：HTTP 静态托管 + WebSocket 房间 + SQLite + LLM 机器人
- `apps/web` — React + Vite 前端（PokerStars 专业风）

## 启动

```bash
pnpm install
cp .env.example .env      # 填入 LLM_BASE_URL / LLM_API_KEY / LLM_MODEL
pnpm dev                  # 打开 http://localhost:8787
```

朋友加入：同一局域网内访问 `http://<你的局域网IP>:8787`，输入 6 位房间码。

## 脚本

| 命令 | 作用 |
|---|---|
| `pnpm dev` | 启动服务端（开发模式，tsx watch） |
| `pnpm build` | 构建前端 + 服务端 |
| `pnpm test` | 运行全部测试 |
| `pnpm typecheck` | 全仓库类型检查 |
