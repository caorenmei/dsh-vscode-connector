# VS Code 连接器

## 功能说明

本插件（`dsh-vscode-connector`）是 DSH 侧的统一协议连接器，与 VS Code 扩展 `vscode-agent-bridge` 和 OpenCode 插件 `opencode-vscode-connector` 配套使用。三者共同遵循 Agent Bridge Protocol v1（`protocolVersion: 1`）。

工作拓扑上，只有 VS Code 扩展在本机回环地址 `127.0.0.1` 开启桥接 HTTP 端口；本插件的 Host 半部分作为**客户端主动出站连接** VS Code 打开的本地端口（通过 SSE 接收 `insert` 事件并回传 `/v1/ack` 确认）。DSH 侧**不会**为了跨应用桥接开启任何额外对外监听端口，也**不需要配置任何桥接 token**（跨进程 Bearer token 由 VS Code 扩展写入本机发现文件，插件自动只读获取）。

## 使用步骤

1. 在 DSH 的插件管理页面安装并启用本 Bundle（仓库根目录即 Bundle）。
2. 在 VS Code 中安装并启用 `vscode-agent-bridge` 扩展，在扩展面板的目标单选框中点选 **`DSH`**。当 `DSH` 旁的圆点变绿时，表示 DSH 已就绪可以接收引用。
3. 在 VS Code 任意编辑器中选中代码（或不选中仅定位光标），按 **`Ctrl+Alt+K`**（macOS 为 **`Cmd+Alt+K`**）。引用会插入当前目标的 DSH 主对话输入框，**只插入、不自动提交**，你可以继续编辑草稿后再手动发送。
4. 再次点击面板中的 `DSH` 单选项可取消选择该目标；取消后按快捷键将按扩展自身策略退回剪贴板格式（`@相对路径#L...`），由你手动粘贴。

## 引用展示规则

- **原生文件 chip**：当路径能安全表达为提及（不含双引号或控制字符）时，优先调用 DSH 原生引用接口插入文件引用 chip。chip 的 `ref` 与复制/发送内容始终是完整路径提及（例如 `@D:\repo\src\app.ts` 或带空格的 `@"D:\my repo\src\a.ts"`），但 chip 在输入框里显示的 **label** 会按接收它的 DSH 会话**当前有效工作目录**分层计算：
  - 有效工作目录取自 DSH `workingDirectory` 服务读取的会话 `workingDirectory` 投影值（例如 `@caorenmei/dsh-worktree-mode` 工作树会话即为该工作树根目录，不会显示 `.agents/worktrees/<分支>/` 前缀；不会使用故意保持初始项目路径不变的会话 `header.cwd`）。当有效目录不可用（如会话非 live 或服务不可达）时，回退使用订阅者初始上报的工作目录。
  1. 文件位于该有效工作目录内：显示相对它的正斜杠路径（如 `src/app.ts`）；
  2. 不在有效工作目录内但位于用户家目录内：显示 `~/` 开头的相对路径；
  3. 其它位置：显示完整绝对路径。
- **行号文本**：DSH 原生引用 chip 本身没有行号字段。选区行号以 `#L` 格式文本插入：插件会把 chip 自带的自动尾随空格替换为 `lineText + ' '`，因此 chip 与行号紧贴无空格、行号末尾带一个空格（例如 chip 后紧贴 `#L20-24 ` 或单行的 `#L12 `）。无选区（无行号文本）时保留 chip 自身空格、不追加文字。如果 chip 已经插入但行号文本写入失败，插件会回失败确认并标记为歧义失败，**绝不**再追加一整份普通文本造成重复。
- **普通文本回退**：无法安全表达为原生提及的路径（例如含双引号）或原生引用接口暂不可用时，退回插入 VS Code 侧生成的 `text` 文本（形如 `@D:\repo\src\a.ts#L20-24` 或反引号代码格式 `` `src/a.ts`#L3 ``，路径与 `#L` 之间无空格，插入时末尾带一个空格），保留已有草稿内容。
- **剪贴板兜底**：VS Code 扩展写入系统剪贴板的字符串始终是 OpenCode 标准格式 `@相对路径#L...`（加尾随空格），与所选目标无关；当 DSH 无可用订阅、正忙或连接失败时，由 VS Code 扩展负责剪贴板回退。

## 多窗口路由

- **不按工作目录过滤文件**：`workspacePolicy` 为 `"any"`，来自任意 VS Code 工作区的文件都可以发送到 DSH 主对话输入框。
- **候选优先级**：同一 DSH Host 内若有多个打开的主对话输入框（多个会话或窗口），内部按「最近获得焦点（`lastFocusedAt`）→ 最近活动（`lastActivityAt`）→ 最近连接序号」排序选择浏览器订阅者。
- **不跨 Agent 改发**：协议层绝不把发给 DSH 的引用改发给 OpenCode，也不反向改发。无订阅者或明确未写入的失败由 VS Code 扩展决定剪贴板兜底。
- **歧义失败不重试**：一旦某次投递出现等确认超时、连接中途断开、chip 已插入但行号失败（`partial-line-text`）等歧义结果，立即停止内部候选切换，避免两个输入框里出现两份引用或迟到插入。

## 连接与热重载

- DSH Host 采用**按需连接**：只有当前至少有一个主对话输入框订阅组件在线（挂载并连接到 Host 内部事件流）时，Host 才保持到 VS Code 的上游 SSE 连接；最后一个订阅者断开后，Host 主动关闭上游连接并注销会话。
- VS Code 窗口重载、扩展重启或监听端口变化时，Host 按周期（默认 3 秒）重新扫描发现目录（默认 `~/.vscode-agent-bridge/ide`）并自动建立新连接；连接失败按 1s → 2s → 4s → … 指数退避重连（封顶 15 秒，带少量随机抖动），收到 `ready` 后重置退避。
- 插件热重载（HMR）期间，Host 的旧内部路由和上游连接会被清理，新实例就绪后浏览器订阅会自动重连并恢复上游连接。若浏览器订阅异常未恢复，刷新一次 DSH 页面即可。

## 协议引用

本实现严格遵循 Agent Bridge Protocol 的 **`protocolVersion: 1`**（整数主版本 `1`）。唯一权威规范文档地址：

https://github.com/caorenmei/vscode-agent-bridge/blob/main/docs/PROTOCOL.md

协议规定了发现文件格式、loopback 校验、Bearer 鉴权、`POST /v1/connect`（SSE 流）、`POST /v1/ack`、`POST /v1/disconnect`、心跳看门狗与 `ambiguous` 歧义语义。本插件注册参数固定为 `agent: "dsh"`、`workspacePolicy: "any"`、`capabilities: ["insert"]`。

DSH Host 与其自身浏览器页面之间的 `/dsh-vscode-connector/events`、`/dsh-vscode-connector/ack`、`/dsh-vscode-connector/presence` 是插件内部通道（走 DSH 自带 `webServer` 并启用 `auth: 'required'` 登录态与同源校验），不属于跨应用协议端点，VS Code 从不调用这些内部路由。

## 限制

- 仅支持通过**本机 HTTP** 提供、且浏览器已登录 DSH 的 Web GUI（依赖 DSH `webServer` 的 `auth: 'required'` Cookie 登录鉴权与同源检查）。不支持 `file://` 协议加载的 Electron 壳页面。
- 同机同时运行多个 DSH Host 进程且都连接同一 VS Code 时，VS Code 侧按协议会话排序规则（工作区匹配得分、连接时间等）选择其中一个上游会话；建议单 Host 使用。
- DSH 原生引用芯片的展示标签由 Host 按接收会话当前有效工作目录（`workingDirectory` 投影）重算，仅影响输入框内显示标签，不改变 `ref` 与最终发送内容。

## 隐私

- 本插件不读取、不保存 DSH 账号凭据或 Cookie（浏览器到 Host 的请求由 DSH 自身机制携带与校验）。
- 从本地发现文件读取到的 loopback 地址与一次性 Bearer token **仅保存在内存中**用于向 VS Code 发起带鉴权的请求，不写入日志、不出现在 URL 查询参数或页面里。
- 只向输入框写入文本或引用 chip，**绝不**调用 `submit()` 提交消息，也不抢夺窗口焦点或弹出遮挡输入框的界面。
