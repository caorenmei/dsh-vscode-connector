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

- **只写纯字符串**：输入框只通过 `inputActions.insertText` 写入 OpenCode 风格的普通文本字符串。绝不调用任何引用/chip 插入接口，不生成引用节点，不使用上游 `nativeReference` 或 `text` 字段；也不会调用 `setDraft` 覆盖已有草稿或调用 `submit()` 自动发送。
- **同工作区 → OpenCode 相对字符串**：当接收会话的有效工作目录与文件所属 VS Code 工作区目录（`workspaceFolder`）一致时，插入 `opencodeText` 原样字符串：无选区如 `@src/a.ts`、单行如 `@src/a.ts#L12`、多行如 `@src/a.ts#L12-30`。
- **跨工作区 → 完整路径字符串**：两者不一致时（包括会话目录位于 `workspaceFolder` 子目录、会话工作目录已移到 worktree 而 VS Code 工作区是主仓、或会话工作目录无法确定），插入 `@` 加完整文件路径再加相同行号后缀，例如 `@D:\my repo\src\a.ts#L12-30`。路径原样使用，含空格也不加引号或反引号。
- **会话有效工作目录与判定规则**：Host 用 `workingDirectory` 服务读取会话提交后的工作目录（相对路径解析的真实基准，支持 worktree 移动），不可用时回退 `session.header.cwd`，再回退浏览器订阅连接时的 `root`（订阅者没有 `cwd` 也会正常连接订阅）。比较前把 `\` 换成 `/`、转小写、去掉末尾多余 `/`，要求与 `workspaceFolder` **完全相等**而非目录包含。每个候选会话独立计算插入字符串（含内部重试下一个候选时），缓存只在单次投递内有效。
- **插入位置、空格与可用阶段**：每次尝试调用 `inputActions.captureInsertion()` 取实时坐标与 `draftRev`，再用 `inputActions.insertText` 写入纯字符串并保护 `draftRev`。写入内容始终是引用原文加一个尾随空格：**正文前不加空格**（无论草稿是否已有内容、光标位置如何），路径内部的空格保持原样。`claimed` 阶段允许插入，仅 `adjudicating`/`submitting`/`sending` 冻结阶段返回非歧义 `busy`。同一输入框的多次投递串行执行。
- **无效 `opencodeText` 不回退**：若 `opencodeText` 缺失、不是字符串或全为空白，插件不写入任何内容并返回 `{ ok: false, reason: 'refused', ambiguous: false }`，绝不退回插入 `text` 或 `filePath`。
- **剪贴板兜底**：VS Code 扩展写入系统剪贴板的字符串始终是 OpenCode 标准格式 `@相对路径#L...`（加尾随空格），与所选目标无关；当 DSH 无可用订阅、正忙或连接失败时，由 VS Code 扩展负责剪贴板回退。

## 多窗口路由

- **不按工作目录过滤文件**：`workspacePolicy` 为 `"any"`，来自任意 VS Code 工作区的文件都可以发送到 DSH 主对话输入框。
- **候选优先级**：同一 DSH Host 内若有多个打开的主对话输入框（多个会话或窗口），按 `presence` 上报顺序选择浏览器订阅者：Host 为每次接受的 `presence` 分配单调递增序号 `lastFocusSeq`，保证最后上报的订阅者严格排第一（同毫秒也不会乱序）。浏览器在主视图会话订阅就绪、切换为主视图会话、窗口聚焦、页面恢复可见时立即上报 `presence`（同一连接串行发送、合并积压），并在页面内点击或聚焦元素时按 200ms 节流上报；窗口聚焦/交互时只上报当前主视图会话的连接，后台会话不会抢占焦点优先级。上传失败的非歧义候选切换按下一候选各自的工作目录重算插入字符串。
- **不跨 Agent 改发**：协议层绝不把发给 DSH 的引用改发给 OpenCode，也不反向改发。无订阅者或明确未写入的失败由 VS Code 扩展决定剪贴板兜底。
- **歧义失败不重试**：一旦某次投递出现等确认超时（`timeout`）、连接中途断开（`connection-lost`）或未知客户端异常（`client-error`）等歧义结果，立即停止内部候选切换，避免两个输入框里出现两份引用或迟到插入。输入框忙碌（`busy`）、根目录已切换（`stale-session`）、草稿并发修改未写入（`draft-changed`）、缺少有效 `opencodeText`（`refused`）等属于明确未写入的非歧义失败，可在剩余预算内尝试下一个候选。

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
- 插入内容为 OpenCode 风格纯字符串；跨工作区时使用完整路径，不创建任何引用节点，因此不会随会话 worktree 切换而指错相对路径。

## 隐私

- 本插件不读取、不保存 DSH 账号凭据或 Cookie（浏览器到 Host 的请求由 DSH 自身机制携带与校验）。
- 从本地发现文件读取到的 loopback 地址与一次性 Bearer token **仅保存在内存中**用于向 VS Code 发起带鉴权的请求，不写入日志、不出现在 URL 查询参数或页面里。
- 只向输入框写入 OpenCode 格式纯文本引用，**绝不**调用 `submit()` 提交消息，也不抢夺窗口焦点或弹出遮挡输入框的界面。
