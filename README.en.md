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

Requirements: `vscode-agent-bridge` extension enabled in VS Code; DSH matching `engines.dsh: ^0.3.0-rc.4 || ^0.4.0-rc.1` (covers `0.3.0-rc.4` through `0.3.x` and `0.4.0-rc.1` through `0.4.x`); DSH Web GUI served over local HTTP with an authenticated browser session; at least one open main conversation page.

## Configuration

Package name is `@caorenmei/dsh-vscode-connector`; patch row id is `dsh-vscode-connector` and `name` is `@caorenmei/dsh-vscode-connector` (`cordis.patch.yml`):

| Key | Default | Description |
| --- | --- | --- |
| `autoConnect` | `true` | When `true`, Host keeps upstream SSE connections to discovered VS Code instances only while at least one browser composer subscriber is online. `false` never connects upstream |
| `discoveryDir` | unset | Optional discovery directory override; otherwise `VSCODE_AGENT_BRIDGE_DISCOVERY_DIR`, then `~/.vscode-agent-bridge/ide` |

## Behavior and limitations

- Press `Ctrl+Alt+K` (`Cmd+Alt+K` on macOS) in VS Code with `DSH` selected in the extension panel. Green dot means a ready DSH upstream session is available; grey means not ready (clipboard fallback applies).
- Only OpenCode-style plain strings are written via `inputActions.insertText` (never chip/reference-node APIs, `nativeReference`, or DSH absolute `text`). When the receiving session's effective workspace matches the VS Code `workspaceFolder`, the string is `opencodeText` verbatim (`@src/a.ts`, `@src/a.ts#L12`, or `@src/a.ts#L12-30`). When they differ — including a session subdirectory, a worktree root vs. the main repo, or an unknown session directory — the string is `'@'` + full `filePath` + the same line suffix (for example `@D:\repo\src\a.ts#L12-30`, with spaces left unquoted).
- Session workspace comes from Host `workingDirectory.get(session)` (follows worktree moves), falling back to `session.header.cwd` and then subscriber `root`. Equality uses normalized exact match (`\`→`/`, lowercase, trailing slashes stripped), not directory containment. Session-relative text is recomputed per candidate browser input box (and cached only within one delivery).
- Insertion uses `inputActions.captureInsertion()` on every attempt for live detect-coordinate offsets and live `draftRev`, then `inputActions.insertText(text + ' ', span)`: the reference is written verbatim with **no leading space** (whether the draft is empty or not) and exactly one trailing space. `claimed` phase is allowed; `adjudicating`/`submitting`/`sending` refuse with non-ambiguous `busy`. Never calls `submit()`.
- If `opencodeText` is missing or blank, the reference is refused without writing anything (`reason: "refused"`, `ambiguous: false`), with no fallback to `text` or `filePath`.
- Routing is `workspacePolicy: "any"` (no cwd filtering). Subscriptions work even when a session summary has no `cwd`. Presence is reported for the main-view session on mount/switch, window focus/visibility, and throttled page `focusin`/`pointerdown`, serialized per connection, and ordered on Host by a monotonic focus sequence (last report wins even within one millisecond). Non-ambiguous nacks (`busy`, `draft-changed`, `refused`, etc.) may try the next candidate (with text recomputed for that session), while ambiguous failures (`timeout`, `connection-lost`, `client-error`) stop immediately and never fall back across agents. Clipboard fallback remains OpenCode relative format (handled by VS Code).
- Requires HTTP-served DSH Web GUI with `auth: 'required'` session cookies (`file://` Electron shells are not supported).

## Protocol

Canonical specification (`protocolVersion: 1`): https://github.com/caorenmei/vscode-agent-bridge/blob/main/docs/PROTOCOL.md

Non-normative pointer: [`PROTOCOL.md`](./PROTOCOL.md). The Host registers `agent: "dsh"`, `workspacePolicy: "any"`, `capabilities: ["insert"]` and calls `POST /v1/connect` (SSE), `POST /v1/ack`, and `POST /v1/disconnect`. Internal Host↔browser routes under `/dsh-vscode-connector/` use DSH `webServer` with `auth: 'required'` and are not part of the cross-application protocol.

## Migrating from `my-vscode-agent-bridge`

Disable/remove the old `my-vscode-agent-bridge` bundle (or update `my-dsh-plugins` dependencies and patch row if installed through that pack) before installing `@caorenmei/dsh-vscode-connector`, so two subscriber components never compete for the same composer.

## Test

```sh
npm test
```

Runs `node --test` on explicit test files with zero external dependencies and without starting DSH.

## License

MIT
