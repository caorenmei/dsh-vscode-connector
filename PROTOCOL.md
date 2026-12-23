# 协议说明（非规范性指引）

本文件仅为仓库导航说明，**不是**协议规范，也不重复定义协议字段或状态机。

## 唯一权威规范

跨进程通信协议 **Agent Bridge Protocol** 的唯一权威定义位于：

- https://github.com/caorenmei/vscode-agent-bridge/blob/main/docs/PROTOCOL.md

- **`protocolVersion`: `1`**（整数 `1`；同时体现在发现文件字段、`/v1/` URL 前缀、`POST /v1/connect` 请求体与 `ready` 事件中）。

本仓库（`dsh-vscode-connector`）以及 `opencode-vscode-connector` 只引用上述规范，不各自维护协议副本。包自身的 `version`（如 `0.1.0`）与 `protocolVersion` 相互独立。

## 本插件在协议中的角色

`dsh-vscode-connector` 是协议的**客户端（Connector）**，与作为服务端的 `vscode-agent-bridge` VS Code 扩展通信：

- 注册参数：
  - `agent`: `"dsh"`（固定）
  - `workspacePolicy`: `"any"`（不按工作目录过滤文件）
  - `capabilities`: `["insert"]`
  - `protocolVersion`: `1`
  - `label`: `"DSH"`，`instanceId`: 插件激活期内固定 UUID，`pid`: DSH Host 进程 PID
- 实际调用的协议端点（均发往 VS Code 的 `http://127.0.0.1:<port>`，带 `Authorization: Bearer <token>`，Node `fetch` 不携带浏览器 `Origin`/`Sec-Fetch-Site` 头）：
  - `POST /v1/connect`：注册并建立 SSE 事件流（接收 `ready`、`insert` 与 `: ping` 心跳）。
  - `POST /v1/ack`：回传引用插入结果（`deliveryId`、`requestId`、`ok`，失败时带 `reason` 与 `ambiguous`）。
  - `POST /v1/disconnect`：停止或最后一个浏览器订阅者断开时，按 `sessionId` 优雅注销上游会话（best-effort）。
- 本插件**不调用健康检查端点**，也**不调用** `POST /v1/rpc`：`/v1/rpc` 供 `opencode-vscode-connector` 的 server 原生工具按需查询编辑器上下文使用，DSH 连接器不使用它。
- 本插件**不监听任何用于跨应用协议的 TCP 端口**，也**不写入或删除任何发现文件**。

## 服务发现

- 发现目录解析优先级（取第一个非空非空白字符串）：
  1. 插件配置项 `config.discoveryDir`；
  2. 环境变量 `VSCODE_AGENT_BRIDGE_DISCOVERY_DIR`；
  3. 默认目录 `~/.vscode-agent-bridge/ide`（即 `path.join(os.homedir(), '.vscode-agent-bridge', 'ide')`）。
- 目录内描述文件命名为数字 PID 加 `.json`（如 `12345.json`）。本插件只读扫描匹配 `/^\d+\.json$/` 的普通文件，按规范校验 `app`、`protocolVersion`、`pid` 存活且非自身、`port`/`origin`（严格 `http://127.0.0.1:<port>`）、`token`（长度 ≥ 32）、`workspaceFolders`、`startedAt`，按 `origin` 去重保留最新 `startedAt`，并在每次连接/重连前重新读取磁盘上的 token。

## DSH 内部通道（不属于跨应用协议）

Host 插件（`bridge.js`）与 DSH 浏览器页面（`client.js`）之间使用 DSH 自带 `webServer` 上的三条内部路由，全部要求 `auth: 'required'`（DSH 登录 Cookie 与同源校验）：

- `GET /dsh-vscode-connector/events`（Host → 浏览器 SSE，事件 `hello`、`insert` 与 `: keepalive`）
- `POST /dsh-vscode-connector/ack`（浏览器 → Host 插入结果确认）
- `POST /dsh-vscode-connector/presence`（浏览器 → Host 输入框焦点上报，用于多订阅者排序）

这些内部路由由浏览器页面自动调用，VS Code 从不访问它们，它们也不属于 Agent Bridge Protocol 的一部分。
