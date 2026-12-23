import { ROUTES, createBridge } from './bridge.js';
import { createLifecycle } from './lifecycle.js';
import { createUpstreamClient, defaultAmbiguous, sanitizeReason } from './upstream.js';
import { createSessionRootResolver } from './session-root.js';

export const inject = ['webServer'];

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
      bridge = createBridge({ resolveSessionRoot: createSessionRootResolver(ctx) });
      upstream = createUpstreamClient({
        discoveryDir,
        label: 'DSH',
        agent: 'dsh',
        workspacePolicy: 'any',
        deliver: async (msg, ctxInfo = {}) => {
          const native = msg?.nativeReference;
          const nativeReference = native
            && typeof native === 'object'
            && typeof native.mention === 'string'
            && typeof native.label === 'string'
            && typeof native.lineText === 'string'
            ? { mention: native.mention, label: native.label, lineText: native.lineText }
            : undefined;
          const text = typeof msg?.text === 'string' && msg.text.trim().length > 0
            ? msg.text
            : String(msg?.opencodeText || msg?.filePath || '');
          const payload = {
            requestId: msg?.requestId,
            filePath: msg?.filePath,
            text,
            ...(typeof msg?.expiresAt === 'number' ? { expiresAt: msg.expiresAt } : {}),
            ...(nativeReference ? { nativeReference } : {})
          };
          const remaining = (typeof msg?.expiresAt === 'number' ? msg.expiresAt : Date.now() + 2500) - Date.now();
          const result = await bridge.notify(payload, {
            totalTimeoutMs: Math.max(1, Math.min(remaining, 2500)),
            ...(ctxInfo?.signal ? { signal: ctxInfo.signal } : {})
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
