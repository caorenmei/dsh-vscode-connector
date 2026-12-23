# dsh-vscode-connector

DSH connector for [`vscode-agent-bridge`](https://github.com/caorenmei/vscode-agent-bridge) that receives file and line references over Agent Bridge Protocol v1 (`protocolVersion: 1`) and inserts native file chips plus line-number text into the DSH main conversation composer. It inserts only and never calls `submit()`.

Part of the three-package suite alongside [`vscode-agent-bridge`](https://github.com/caorenmei/vscode-agent-bridge) (VS Code extension, the only process listening on a loopback port) and [`opencode-vscode-connector`](https://github.com/caorenmei/opencode-vscode-connector) (OpenCode connector).

- Plain JavaScript, no build step, **zero npm runtime dependencies**.
- DSH Host acts as an **outbound protocol client**: it opens no cross-application listening port, writes no descriptor files, and needs no user-configured bridge token.

## Install

In DSH Web GUI go to **Plugins → Add plugin** and enter:

```text
github:caorenmei/dsh-vscode-connector#main
```

The repository root is the bundle (`dsh.bundle.patch` and `./client` export), so no `&path:` suffix is needed. Pin a commit SHA instead of `#main` to lock a version. Git-sourced bundles do not get a registry update button in DSH: remove and re-add, or install a new commit spec, to update. For local development, pass the absolute path of a local checkout to **Add plugin**.

Requirements: `vscode-agent-bridge` extension enabled in VS Code; DSH matching `engines.dsh: ^0.3.0-rc.4` (verified on `0.3.0-rc.4`); DSH Web GUI served over local HTTP with an authenticated browser session; at least one open main conversation page.

## Configuration

Patch row id/name is `dsh-vscode-connector` (`cordis.patch.yml`):

| Key | Default | Description |
| --- | --- | --- |
| `autoConnect` | `true` | When `true`, Host keeps upstream SSE connections to discovered VS Code instances only while at least one browser composer subscriber is online. `false` never connects upstream |
| `discoveryDir` | unset | Optional discovery directory override; otherwise `VSCODE_AGENT_BRIDGE_DISCOVERY_DIR`, then `~/.vscode-agent-bridge/ide` |

## Behavior and limitations

- Press `Ctrl+Alt+K` (`Cmd+Alt+K` on macOS) in VS Code with `DSH` selected in the extension panel. Green dot means a ready DSH upstream session is available; grey means not ready (clipboard fallback applies).
- Chip `ref` keeps the full mention (`@D:\repo\src\a.ts` or `@"D:\my repo\a.ts"`); chip label is shown relative to the receiving session's **current effective working directory** (read on Host via the `workingDirectory` service/projection, so worktree sessions created by `dsh-worktree-mode` get worktree-relative labels without `.agents/worktrees/...` prefixes rather than the immutable session header `cwd`; falls back to subscriber `root` when unavailable), `~/` for home, or absolute otherwise. Line numbers follow as plain text such as `#L12-30` flush against the chip with no space before `#L` and one trailing space after it (the chip's automatic space is replaced; `<chip>#L20-24 `) because DSH native chips have no line-number field; plain-text fallback is `mention#L20-24` with no space before `#L`. Clipboard fallback is always OpenCode format `@rel/path#L...` (handled by VS Code).
- Routing is `workspacePolicy: "any"` (no cwd filtering). With multiple DSH composers, the most recently focused subscriber wins; non-ambiguous nacks (`busy`, `stale-session`, etc.) may try the next candidate, while ambiguous failures (`timeout`, `connection-lost`, `partial-line-text`) stop immediately and never fall back across agents.
- Requires HTTP-served DSH Web GUI with `auth: 'required'` session cookies (`file://` Electron shells are not supported). Paths with quotes or control characters fall back to plain/backtick text.

## Protocol

Canonical specification (`protocolVersion: 1`): https://github.com/caorenmei/vscode-agent-bridge/blob/main/docs/PROTOCOL.md

Non-normative pointer: [`PROTOCOL.md`](./PROTOCOL.md). The Host registers `agent: "dsh"`, `workspacePolicy: "any"`, `capabilities: ["insert"]` and calls `POST /v1/connect` (SSE), `POST /v1/ack`, and `POST /v1/disconnect`. Internal Host↔browser routes under `/dsh-vscode-connector/` use DSH `webServer` with `auth: 'required'` and are not part of the cross-application protocol.

## Migrating from `my-vscode-agent-bridge`

Disable/remove the old `my-vscode-agent-bridge` bundle (or update `my-dsh-plugins` dependencies and patch row if installed through that pack) before installing `dsh-vscode-connector`, so two subscriber components never compete for the same composer.

## Test

```sh
npm test
```

Runs `node --test` on explicit test files with zero external dependencies and without starting DSH.

## License

MIT
