# dsh-vscode-connector

DeepSeek Harness（DSH）侧的 VS Code 文件/行号引用连接器。它作为客户端出站连接 VS Code 扩展暴露的本机桥接服务，把选中的文件与行号以 **OpenCode 标准引用文本（`@相对路径#L...`）**的形式插入主对话输入框，只插入、不自动提交。

本插件是三件套之一，三者通过统一的 Agent Bridge Protocol v1 协作：

| 组件 | 仓库 | 角色 |
| --- | --- | --- |
| `vscode-agent-bridge` | https://github.com/caorenmei/vscode-agent-bridge | VS Code 扩展：唯一开启本地 loopback HTTP 端口（协议服务端）与发现文件，面板选择目标并发送快捷键引用 |
| `opencode-vscode-connector` | https://github.com/caorenmei/opencode-vscode-connector | OpenCode 连接器（TUI 输入框 + server 原生工具） |
| `dsh-vscode-connector` | https://github.com/caorenmei/dsh-vscode-connector | **本仓库**：DSH 连接器（Host 出站客户端 + 浏览器 OpenCode 格式文本插入） |

- 纯 JavaScript（原生 ESM Host + classic script 浏览器端），**无需任何构建步骤**。
- **零 npm 运行时依赖**（不声明 `dependencies`，也不需要 `npm install`）。
- 不在 DSH 侧为跨应用桥接开启额外 TCP 端口，不写 `~/.dsh` 下的描述文件，也不需要手动配置桥接 token。

## 安装

前置条件见下节。在 DSH Web GUI 中进入 **Plugins → Add plugin**，输入以下 Git Bundle spec：

```text
github:caorenmei/dsh-vscode-connector#main
```

- **仓库根目录即 Bundle**：`package.json` 带有 `dsh.bundle.patch` 与 `./client` 导出，因此**不需要** `&path:` 子目录后缀。
- **固定版本**：如需锁定不可变版本，可将 `#main` 替换为具体的 commit SHA，例如 `github:caorenmei/dsh-vscode-connector#<commit-sha>`（把尖括号占位替换为实际 SHA 字符串即可）。`pnpm` 从 Git 安装时不会触发 `prepare` 等构建脚本。
- **更新方式**：DSH 对 Git 来源的 Bundle 不显示 registry 更新按钮。需要更新到最新 `main` 时，可在插件页移除后重新添加同一 spec，或使用带新版本/commit SHA 的 spec 重新安装。
- **本地开发**：在 **Plugins → Add plugin** 中直接输入本地仓库目录的绝对路径（如 `D:\path\to\dsh-vscode-connector`），DSH 会以目录链接方式挂载。

安装后 DSH 会加载 Host 插件（`index.js`）并通过 `dsh.client` 自动向 Web 页面注入 `client.js`。请确保有一个**已打开的主对话页面**（会话头部操作槽或 Hero 选项槽中已挂载订阅组件，通常打开会话页面即自动完成）。

## 前置要求

1. **VS Code 扩展**：已安装并启用 [`vscode-agent-bridge`](https://github.com/caorenmei/vscode-agent-bridge)。旧版基于 `my-vscode-agent-bridge` 监听端口的 VS Code 扩展不兼容，请使用支持统一 Agent Bridge Protocol 的版本。
2. **DSH 版本**：满足 `engines.dsh: "^0.3.0-rc.4 || ^0.4.0-rc.1"`（覆盖 `0.3.0-rc.4` 至 `0.3.x`，以及 `0.4.0-rc.1` 至 `0.4.x`）。注意预发布版本必须使用带 `-rc.x` 的版本范围，`^0.3.0` 无法匹配 `0.3.0-rc.4`，`^0.4.0` 无法匹配 `0.4.0-rc.1`。
3. **Web GUI 形态**：DSH 通过**本机 HTTP** 提供 Web GUI（例如 `http://127.0.0.1:58122`），且浏览器已经登录（内部路由使用 `auth: 'required'` 的登录 Cookie 与同源校验）。不支持 `file://` Electron 壳。
4. **主对话页面**：至少打开一个 DSH 主对话页面（带输入框）。

## 配置

本插件包名为 `@caorenmei/dsh-vscode-connector`，在 `cordis.patch.yml` 中插入的插件行 `id` 为 `dsh-vscode-connector`、`name` 为 `@caorenmei/dsh-vscode-connector`。如需修改配置，可在更高优先级的 patch 中覆盖该行 `config`（注意覆盖会替换整份 `config`）：

```yaml
- insert:
    - id: dsh-vscode-connector
      name: '@caorenmei/dsh-vscode-connector'
      config:
        autoConnect: true
        # discoveryDir: "C:\\custom\\discovery\\dir" # 可选
```

| 配置项 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `autoConnect` | boolean | `true` | 是否在有浏览器主对话订阅者在线时自动出站连接 VS Code。设为 `false` 时永远不连接 VS Code（仅保留内部订阅通道） |
| `discoveryDir` | string | 见说明 | 可选的发现目录覆盖。缺省或空白时依次读取环境变量 `VSCODE_AGENT_BRIDGE_DISCOVERY_DIR`、默认目录 `~/.vscode-agent-bridge/ide` |

## 使用方式、引用格式与圆点语义

1. 在 VS Code 的 `vscode-agent-bridge` 面板中，将目标单选为 **`DSH`**。
2. 在编辑器中选中若干行（或不选中）并按 **`Ctrl+Alt+K`**（macOS：`Cmd+Alt+K`）。
3. 引用进入当前聚焦的 DSH 主对话输入框草稿，**不会自动发送**；你可以接着输入指令再手动提交。
4. 再次点击 `DSH` 单选项可取消选中，之后按快捷键退回剪贴板。

**绿 / 灰圆点语义**：

- **绿点（已连接/就绪）**：表示 `DSH` 目标的上游协议会话已就绪可用。本插件按需维持上游连接：Host 至少连上一个 VS Code 实例且当前有至少一个主对话输入框订阅在线时，上游 SSE 会话处于 `ready` 状态，圆点变绿。
- **灰点（未就绪）**：表示当前没有可用的 DSH 上游会话（例如没有打开的主对话订阅、DSH 未连接、`autoConnect: false`、或扩展尚未发现 DSH）。此时按快捷键不会向 DSH 投递，由扩展按自身策略把 OpenCode 标准格式引用写入剪贴板。

**引用格式与失败语义（只插入纯字符串，不使用任何 chip / 引用节点接口）**：

- **同工作区 → OpenCode 相对路径字符串**：当接收会话的有效工作目录与 VS Code 工作区目录（`workspaceFolder`）一致时，插入上游 `opencodeText` 原样字符串：无选区 `@src/a.ts`、单行 `@src/a.ts#L12`、多行 `@src/a.ts#L12-30`。
- **跨工作区 → 完整路径字符串**：两者不一致时（包括会话目录是 VS Code 工作区的子目录、会话在 worktree 而 VS Code 在主仓、或会话工作目录无法确定），插入 `` `@完整路径` `` 加同样的行号后缀，例如 `@D:\repo\src\a.ts#L12-30`。含空格也不加引号，只写普通字符。
- **会话有效工作目录与相等判定**：Host 通过 `workingDirectory` 服务读取会话提交后的有效工作目录（支持 worktree 移动，优先于不变的 `header.cwd` 和浏览器上报的初始 `root`）。比较前统一 `\`→`/`、转小写、去末尾多余 `/`，要求与 `workspaceFolder` **完全相等**（不是目录包含）。
- **插入位置与空格**：只调用 `inputActions.insertText` 写字符串，用 `captureInsertion()` 返回的实时坐标与 `draftRev` 做版本保护。写入内容始终是引用原文后追加一个空格，**前面不加空格**（无论草稿是否已有内容、光标在何处）；路径内部的空格保持原样。输入框处于 `claimed`（命令参数输入）时也允许插入，仅提交冻结阶段（`adjudicating`/`submitting`/`sending`）回 `busy`。
- `opencodeText` 缺失或全为空白时不写入任何内容，回非歧义失败 `refused`（不直接拿 `text` 顶替）。剪贴板兜底由 VS Code 扩展负责（始终是 `@相对路径#L...` 加尾随空格）。

**多订阅者选择**：不按工作目录过滤文件（`workspacePolicy: "any"`）。同一 Host 内多个会话/窗口同时在线时，优先投递给最近上报 `presence` 的订阅者（Host 按单调序号记录上报先后，同毫秒也保证最后上报者第一）；浏览器在主视图会话挂载/切换、窗口聚焦、页面可见、页面内点击或聚焦输入时上报主视图会话的 `presence`，且即使会话没有初始 `cwd` 也会正常订阅。若收到明确未写入的非歧义失败（如 `busy`、`draft-changed`、`refused`），在剩余预算内尝试下一个候选输入框（并按下一个会话的工作区重新计算字符串）；若为歧义失败（如 `timeout`、`connection-lost`、`client-error`），立即停止以避免重复插入，绝不跨 Agent 改发给 OpenCode。

## 已知限制

- 插入的是 OpenCode 风格纯字符串（不生成任何 chip）。跨工作区时使用完整路径字符串，与剪贴板兜底使用的相对路径格式不同。
- 不支持 `file://` Electron 壳页面（依赖 DSH `webServer` 的 `auth: 'required'` Cookie 登录态与同源校验，需通过本机 HTTP 访问且浏览器已登录）。
- 同机运行多个 DSH Host 进程时，VS Code 会在多个 `agent: "dsh"` 上游会话间按协议规则选择；建议单 Host。
- Host 仅在至少一个浏览器订阅在线时连接 VS Code。VS Code 窗口重载后自动按发现目录重连（退避约 1s..15s）；插件热重载后浏览器订阅会自动重连，个别异常情况下刷新 DSH 页面即可。

## 协议

- **唯一权威规范**：[`vscode-agent-bridge/docs/PROTOCOL.md`](https://github.com/caorenmei/vscode-agent-bridge/blob/main/docs/PROTOCOL.md)（**`protocolVersion: 1`**）。
- **本仓库说明指针**：[`PROTOCOL.md`](./PROTOCOL.md)（非规范性指引）。

`dsh-vscode-connector` 作为协议**客户端**出站接入 VS Code 服务端：

- 注册 `agent: "dsh"`、`workspacePolicy: "any"`、`capabilities: ["insert"]`、`protocolVersion: 1`；
- 调用 `POST /v1/connect`（SSE 流）、`POST /v1/ack`（插入确认，携带 `ambiguous`）与 `POST /v1/disconnect`（停止时优雅注销）；
- 使用发现文件 `~/.vscode-agent-bridge/ide/` 下按 PID 命名的 `.json` 文件发现 VS Code 实例与临时 Bearer token，不写入或删除发现文件，不调用 `/v1/rpc`，不监听对外桥接端口。

Host 与浏览器之间的内部通道（`GET /dsh-vscode-connector/events`、`POST /dsh-vscode-connector/ack`、`POST /dsh-vscode-connector/presence`）走 DSH 自身的 `webServer`，全部使用 `auth: 'required'`，只服务于本插件内部，不属于跨应用协议。

## 从旧版 `my-vscode-agent-bridge` 迁移

旧版插件（包名/行 id `my-vscode-agent-bridge`，位于 `vscode-opencode-bridge` monorepo 的 `dsh-plugin/` 子目录）采用「VS Code 出站连接 DSH」的旧拓扑。新旧两套不要同时启用，否则会出现两套订阅组件竞争同一输入框或路由冲突：

1. **单独安装过旧 Bundle**：在 DSH 插件页停用并移除 `my-vscode-agent-bridge`（旧 spec 形如 `github:caorenmei/vscode-opencode-bridge#main&path:/dsh-plugin`），再安装本 Bundle `github:caorenmei/dsh-vscode-connector#main`。
2. **通过 `my-dsh-plugins` 合集安装**：需要同步修改合集仓库（不在本插件自动修改范围内）：
   - 将合集 `package.json` 中 `"my-vscode-agent-bridge": "github:caorenmei/vscode-opencode-bridge#main&path:/dsh-plugin"` 依赖替换为 `"@caorenmei/dsh-vscode-connector": "github:caorenmei/dsh-vscode-connector#main"`（并按合集 README 处理 `pnpm-workspace.yaml` 与 lockfile）；
   - 将合集 `cordis.patch.yml` 中 `id: my-vscode-agent-bridge` / `name: my-vscode-agent-bridge` 的行改为 `id: dsh-vscode-connector` / `name: '@caorenmei/dsh-vscode-connector'`；
   - 更新后重新安装/重组合集，不要再单独挂载旧 `my-vscode-agent-bridge`。
3. **新旧行为差异**：
   - 包名为 `@caorenmei/dsh-vscode-connector`，插件行 id 为 `dsh-vscode-connector`；新增可选配置 `autoConnect`、`discoveryDir`。
   - 不再写入 `~/.dsh/ide/dsh-*.json` 描述文件，不再暴露 `/my-vscode-agent-bridge/notify` 或 `/health` 匿名 HTTP 路由（内部路由前缀改为 `/dsh-vscode-connector/` 且全部要求登录态）。
   - VS Code 端不再需要旧版连接 DSH 的 `dshClient` 逻辑；只需在 `vscode-agent-bridge` 面板选择 `DSH` 目标即可（圆点变绿后按快捷键）。

## 开发与测试

仓库零外部 npm 依赖，无需 `npm install`，也不要求安装 pnpm 或启动 DSH：

```powershell
npm test
# 等价于（显式列出测试文件，跨 shell 可移植）：
node --test tests/bridge.test.mjs tests/upstream.test.mjs tests/integration-chain.test.mjs tests/client.test.mjs tests/packages.test.mjs
```

测试覆盖：内部订阅 Hub（标签计算、焦点路由、确认关联、歧义/超时/中止/去重/销毁）、协议 v1 出站客户端（描述文件解析去重、SSE 跨 chunk UTF-8 解析、退避/401/426/看门狗/ready 超时、幂等启停与断线重读 token）、`createLifecycle` 与 `index.js` 全链路集成（真实 HTTP SSE + ack）、`client.js` 在 `node:vm` 中的原生 chip/回退/去重/过期行为，以及包清单/locale/文档一致性静态检查。

## License

MIT
