import { ROUTES, createBridge } from './bridge.js';
import { createLifecycle } from './lifecycle.js';
import { createUpstreamClient, defaultAmbiguous, sanitizeReason } from './upstream.js';
import { createSessionRootResolver } from './session-root.js';

export const inject = ['webServer'];

function normalizeWorkspacePath(value) {
  if (typeof value !== 'string' || value.trim().length === 0) return '';
  let normalized = value.replace(/\\/g, '/').toLowerCase();
  while (normalized.length > 1 && normalized.endsWith('/')) normalized = normalized.slice(0, -1);
  return normalized;
}

function sameWorkspace(left, right) {
  const normalizedLeft = normalizeWorkspacePath(left);
  const normalizedRight = normalizeWorkspacePath(right);
  return normalizedLeft.length > 0
    && normalizedRight.length > 0
    && normalizedLeft === normalizedRight;
}

function lineSuffixOf(opencodeText) {
  const match = /(#L\d+(?:-\d+)?)$/.exec(opencodeText);
  return match ? match[1] : '';
}

export function apply(ctx, rawConfig = {}) {
  const autoConnect = rawConfig?.autoConnect !== false;
  const discoveryDir = typeof rawConfig?.discoveryDir === 'string' && rawConfig.discoveryDir.trim().length > 0
    ? rawConfig.discoveryDir
    : undefined;

  ctx.effect(() => {
    let disposed = false;
    const routeDisposers = [];
    let lifecycle = null;
    let bridge = null;
    let upstream = null;

    const cleanup = () => {
      if (disposed) return;
      disposed = true;
      for (const dispose of [...routeDisposers].reverse()) {
        try { dispose?.(); } catch { /* continue releasing remaining routes */ }
      }
      routeDisposers.length = 0;
      if (lifecycle) {
        try { lifecycle.dispose(); } catch { /* ignore */ }
        lifecycle = null;
      }
      if (upstream) {
        try {
          const stopping = upstream.stop();
          if (stopping && typeof stopping.catch === 'function') stopping.catch(() => {});
        } catch { /* ignore */ }
      }
      if (bridge) {
        try { bridge.dispose(); } catch { /* ignore */ }
      }
    };

    try {
      bridge = createBridge();
      const resolveSessionRoot = createSessionRootResolver(ctx);
      upstream = createUpstreamClient({
        discoveryDir,
        label: 'DSH',
        agent: 'dsh',
        workspacePolicy: 'any',
        deliver: async (msg, ctxInfo = {}) => {
          const opencodeText = typeof msg?.opencodeText === 'string' ? msg.opencodeText : '';
          if (opencodeText.trim().length === 0) {
            return { ok: false, reason: 'refused', ambiguous: false };
          }
          const fullPathText = `@${typeof msg?.filePath === 'string' ? msg.filePath : ''}${lineSuffixOf(opencodeText)}`;
          const workspaceFolder = typeof msg?.workspaceFolder === 'string' ? msg.workspaceFolder : '';
          const workspaceRootCache = new Map();
          const sessionWorkspaceOf = (candidate) => {
            const sessionId = typeof candidate?.sessionId === 'string' ? candidate.sessionId : '';
            const fallbackRoot = typeof candidate?.root === 'string' ? candidate.root : '';
            const cacheKey = `${sessionId}\u0000${fallbackRoot}`;
            if (!workspaceRootCache.has(cacheKey)) {
              let resolved;
              try {
                resolved = resolveSessionRoot(sessionId);
              } catch {
                resolved = undefined;
              }
              workspaceRootCache.set(cacheKey, resolved || fallbackRoot);
            }
            return workspaceRootCache.get(cacheKey);
          };
          const payload = {
            requestId: msg?.requestId,
            filePath: msg?.filePath,
            text: opencodeText,
            ...(typeof msg?.expiresAt === 'number' ? { expiresAt: msg.expiresAt } : {})
          };
          const remaining = (typeof msg?.expiresAt === 'number' ? msg.expiresAt : Date.now() + 2500) - Date.now();
          const result = await bridge.notify(payload, {
            totalTimeoutMs: Math.max(1, Math.min(remaining, 2500)),
            ...(ctxInfo?.signal ? { signal: ctxInfo.signal } : {}),
            textForCandidate: (candidate) => (
              sameWorkspace(sessionWorkspaceOf(candidate), workspaceFolder) ? opencodeText : fullPathText
            )
          });
          if (result.ok) return { ok: true };
          const reason = result.reason || 'unavailable';
          return {
            ok: false,
            reason: sanitizeReason(reason),
            ambiguous: typeof result.ambiguous === 'boolean' ? result.ambiguous : defaultAmbiguous(reason)
          };
        }
      });

      routeDisposers.push(ctx.webServer.register({
        kind: 'exact',
        path: ROUTES.events,
        auth: 'required',
        handler: (req, res) => bridge.handleEventsRequest(req, res)
      }));
      routeDisposers.push(ctx.webServer.register({
        kind: 'exact',
        path: ROUTES.ack,
        auth: 'required',
        handler: (req, res) => bridge.handleAckRequest(req, res)
      }));
      routeDisposers.push(ctx.webServer.register({
        kind: 'exact',
        path: ROUTES.presence,
        auth: 'required',
        handler: (req, res) => bridge.handlePresenceRequest(req, res)
      }));

      lifecycle = createLifecycle({ bridge, upstream, autoConnect });
      lifecycle.start();
    } catch (error) {
      cleanup();
      throw error;
    }

    return cleanup;
  });
}
