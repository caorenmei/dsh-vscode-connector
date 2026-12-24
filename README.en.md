# dsh-vscode-connector

DSH connector for [`vscode-agent-bridge`](https://github.com/caorenmei/vscode-agent-bridge) that receives file and line references over Agent Bridge Protocol v1 (`protocolVersion: 1`) and inserts OpenCode-format plain-text references (`@relative/path#L...`) into the DSH main conversation composer. It inserts only and never calls `submit()`.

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
- The composer receives only the upstream `opencodeText` verbatim (`@src/a.ts`, `@src/a.ts#L12`, or `@src/a.ts#L12-30`) plus one trailing space — never a native DSH file chip and never the DSH absolute-path `text` or `nativeReference`. A single leading space is added when a non-empty draft does not already end in whitespace. Paths are relative to the VS Code `workspaceFolder` with forward slashes (no quotes around spaces) and are not recomputed against the DSH session `workingDirectory` or worktree. Clipboard fallback is the same OpenCode format (`opencodeText + " "`, handled by VS Code).
- If `opencodeText` is missing or blank, the reference is refused without writing anything (`reason: "refused"`, `ambiguous: false`), with no fallback to `text` or `filePath`.
- Routing is `workspacePolicy: "any"` (no cwd filtering). With multiple DSH composers, the most recently focused subscriber wins; non-ambiguous nacks (`busy`, `stale-session`, `draft-changed`, `refused`, etc.) may try the next candidate, while ambiguous failures (`timeout`, `connection-lost`, `client-error`) stop immediately and never fall back across agents.
- Requires HTTP-served DSH Web GUI with `auth: 'required'` session cookies (`file://` Electron shells are not supported). Inserted references are plain OpenCode-format text and do not create native file chips.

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
