/**
 * Resolve a DSH session's CURRENT effective working directory on the Host.
 *
 * Why not `session.header.cwd` / summary `cwd`? DSH's session header `cwd` is
 * immutable by design (it keeps the original project root so the sidebar keeps
 * grouping the session under that project). Worktree plugins such as
 * `@caorenmei/dsh-worktree-mode` and DSH's built-in `worktrees` service move a
 * session's real working directory via `workingDirectory.set`, which appends a
 * `workspace-root/change` event folded into the `workingDirectory` projection.
 * `ctx.get('workingDirectory').get(session)` reads that committed directory
 * synchronously from memory (no I/O) and is the exact base DSH resolves
 * relative paths from.
 */

function safeGetService(ctx, name) {
  try {
    return ctx.get(name);
  } catch {
    return undefined;
  }
}

function safeInvoke(fn) {
  try {
    return fn();
  } catch {
    return undefined;
  }
}

/**
 * @param {object} ctx DSH Host Cordis context (only `ctx.get` is required; optional).
 * @returns {(sessionId: unknown) => string | undefined} Resolver returning an absolute effective directory or undefined.
 */
export function createSessionRootResolver(ctx) {
  return function resolveSessionRoot(sessionId) {
    if (typeof sessionId !== 'string' || sessionId.length === 0) return undefined;
    if (!ctx || typeof ctx.get !== 'function') return undefined;

    try {
      const sessions = safeGetService(ctx, 'sessions');
      let session = sessions && typeof sessions.get === 'function'
        ? safeInvoke(() => sessions.get(sessionId))
        : undefined;

      if (!session) {
        const agents = safeGetService(ctx, 'agents');
        const agent = agents && typeof agents.get === 'function'
          ? safeInvoke(() => agents.get(sessionId))
          : undefined;
        if (agent && typeof agent === 'object' && agent.session) {
          session = agent.session;
        }
      }

      if (!session || typeof session !== 'object') return undefined;

      const workingDirectory = safeGetService(ctx, 'workingDirectory');
      if (workingDirectory && typeof workingDirectory.get === 'function') {
        const dir = safeInvoke(() => workingDirectory.get(session));
        if (typeof dir === 'string' && dir.length > 0) return dir;
      }

      const headerCwd = session.header && typeof session.header.cwd === 'string'
        ? session.header.cwd
        : '';
      return headerCwd.length > 0 ? headerCwd : undefined;
    } catch {
      return undefined;
    }
  };
}
