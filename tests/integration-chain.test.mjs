import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import * as indexModule from '../index.js';
import { ROUTES, createBridge } from '../bridge.js';
import { createLifecycle } from '../lifecycle.js';
import { defaultAmbiguous } from '../upstream.js';

const TOKEN = 'c'.repeat(64);
const PID_FOR_FILE = process.ppid !== process.pid ? process.ppid : 123456;
const ROOT_DRIVE = path.parse(os.homedir()).root;
const ROOT_A = path.join(ROOT_DRIVE, 'dsh-chain-test-a');
const ROOT_B = path.join(ROOT_DRIVE, 'dsh-chain-test-b');

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate, timeoutMs = 2500, label = 'condition') {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if (predicate()) return;
    } catch {
      // keep polling
    }
    await delay(5);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function normalizePath(value) {
  let s = value.replace(/\\/g, '/').toLowerCase();
  if (s.length > 1 && s.endsWith('/')) s = s.slice(0, -1);
  return s;
}

function matchesDirectory(filePath, directory) {
  const file = normalizePath(filePath);
  const dir = normalizePath(directory);
  if (!file || !dir) return false;
  return file === dir || file.startsWith(`${dir}/`);
}

/**
 * Realistic in-process fake of vscode-agent-bridge server endpoints and its
 * candidate delivery loop (spec §6, §8.1, §9.1-9.2).
 */
async function startFakeVscode(t) {
  const state = {
    sessions: new Map(),
    pendingByDeliveryId: new Map(),
    connectBodies: [],
    receivedAcks: [],
    rejectedAcks: [],
    disconnects: [],
    sentInserts: [],
    sessionCounter: 0,
    connectCounter: 0
  };

  function settlePending(entry, outcome) {
    if (!entry || entry.settled) return;
    entry.settled = true;
    clearTimeout(entry.timer);
    state.pendingByDeliveryId.delete(entry.deliveryId);
    const session = state.sessions.get(entry.sessionId);
    if (session) session.pending.delete(entry.deliveryId);
    entry.resolve(outcome);
  }

  function closeSession(session) {
    if (!session || session.closed) return;
    session.closed = true;
    clearInterval(session.heartbeatTimer);
    if (state.sessions.get(session.sessionId) === session) {
      state.sessions.delete(session.sessionId);
    }
    for (const entry of [...session.pending.values()]) {
      settlePending(entry, { ok: false, reason: 'connection-lost', ambiguous: true });
    }
    if (!session.res.writableEnded) {
      try { session.res.end(); } catch { /* ignore */ }
    }
  }

  function json(res, status, body, extraHeaders = {}) {
    const text = JSON.stringify(body);
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'content-length': Buffer.byteLength(text),
      ...extraHeaders
    });
    res.end(text);
  }

  const server = http.createServer(async (req, res) => {
    // §5.2 strict request checks.
    const expectedHost = `127.0.0.1:${server.address().port}`;
    if (String(req.headers.host || '').toLowerCase() !== expectedHost) {
      return json(res, 403, { ok: false, reason: 'forbidden-host' });
    }
    if (req.headers.origin !== undefined || req.headers['sec-fetch-site'] !== undefined) {
      return json(res, 403, { ok: false, reason: 'forbidden-origin' });
    }
    const url = new URL(req.url, 'http://127.0.0.1');
    if (!url.pathname.startsWith('/v1/')) {
      return json(res, 404, { ok: false, reason: 'unknown-route' });
    }
    if (req.headers.authorization !== `Bearer ${TOKEN}`) {
      return json(res, 401, { ok: false, reason: 'unauthorized' });
    }

    const known = ['/v1/connect', '/v1/ack', '/v1/disconnect'];
    if (known.includes(url.pathname) && req.method !== 'POST') {
      return json(res, 405, { ok: false, reason: 'method-not-allowed' }, { allow: 'POST' });
    }

    if (req.method === 'POST') {
      const chunks = [];
      let size = 0;
      let tooLarge = false;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 65536) { tooLarge = true; break; }
        chunks.push(chunk);
      }
      if (tooLarge) return json(res, 413, { ok: false, reason: 'body-too-large' });
      let body;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('not object');
      } catch {
        return json(res, 400, { ok: false, reason: 'invalid-body' });
      }

      if (url.pathname === '/v1/connect') {
        if (Number.isInteger(body.protocolVersion) && body.protocolVersion !== 1) {
          return json(res, 426, { ok: false, reason: 'unsupported-protocol-version', supported: [1] });
        }
        if (body.protocolVersion !== 1
          || (body.agent !== 'dsh' && body.agent !== 'opencode')
          || typeof body.instanceId !== 'string' || body.instanceId.length < 1 || body.instanceId.length > 200
          || !Number.isInteger(body.pid) || body.pid <= 0
          || !Array.isArray(body.workspaceRoots) || body.workspaceRoots.length > 32
          || (body.workspacePolicy !== undefined && body.workspacePolicy !== 'strict' && body.workspacePolicy !== 'any')) {
          return json(res, 400, { ok: false, reason: 'invalid-connect' });
        }

        for (const existing of [...state.sessions.values()]) {
          if (existing.agent === body.agent && existing.instanceId === body.instanceId) {
            closeSession(existing);
          }
        }

        state.connectCounter += 1;
        state.connectBodies.push({ ...body, tokenUsedMatches: true });
        const sessionId = crypto.randomUUID();
        const session = {
          sessionId,
          instanceId: body.instanceId,
          agent: body.agent,
          pid: body.pid,
          label: body.label || '',
          workspaceRoots: body.workspaceRoots,
          workspacePolicy: body.workspacePolicy || 'any',
          capabilities: Array.isArray(body.capabilities) ? body.capabilities : ['insert'],
          res,
          connectedAt: Date.now(),
          closed: false,
          pending: new Map(),
          heartbeatTimer: null
        };
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache, no-store, no-transform',
          connection: 'keep-alive',
          'x-accel-buffering': 'no'
        });
        res.flushHeaders?.();
        res.write('retry: 1000\n\n');
        state.sessions.set(sessionId, session);
        session.heartbeatTimer = setInterval(() => {
          if (!session.closed && !res.writableEnded && !res.destroyed) {
            res.write(': ping\n\n');
          }
        }, 15000);
        session.heartbeatTimer.unref?.();
        res.write(`event: ready\ndata: ${JSON.stringify({ sessionId, protocolVersion: 1, heartbeatMs: 15000 })}\n\n`);

        const cleanup = () => closeSession(session);
        req.on('close', cleanup);
        res.on('close', cleanup);
        res.on('error', cleanup);
        return;
      }

      if (url.pathname === '/v1/ack') {
        const reason = body.reason;
        const valid = typeof body.deliveryId === 'string' && body.deliveryId.length >= 1 && body.deliveryId.length <= 200
          && typeof body.requestId === 'string' && body.requestId.length >= 1 && body.requestId.length <= 200
          && typeof body.ok === 'boolean'
          && (reason === undefined || (typeof reason === 'string' && /^[a-z0-9][a-z0-9-]{0,63}$/.test(reason)))
          && (body.ambiguous === undefined || typeof body.ambiguous === 'boolean');
        if (!valid) {
          state.rejectedAcks.push({ status: 400, body });
          return json(res, 400, { ok: false, reason: 'invalid-ack' });
        }
        const entry = state.pendingByDeliveryId.get(body.deliveryId);
        if (!entry || entry.settled || entry.requestId !== body.requestId) {
          state.rejectedAcks.push({ status: 404, body });
          return json(res, 404, { ok: false, reason: 'unknown-delivery' });
        }
        state.receivedAcks.push({ body });
        const outcome = body.ok
          ? { ok: true }
          : {
              ok: false,
              reason: reason || 'refused',
              ambiguous: typeof body.ambiguous === 'boolean' ? body.ambiguous : defaultAmbiguous(reason || 'refused')
            };
        settlePending(entry, outcome);
        return json(res, 200, { ok: true });
      }

      if (url.pathname === '/v1/disconnect') {
        if (typeof body.sessionId !== 'string' || body.sessionId.length < 1 || body.sessionId.length > 200) {
          return json(res, 400, { ok: false, reason: 'invalid-body' });
        }
        state.disconnects.push(body.sessionId);
        const session = state.sessions.get(body.sessionId);
        if (session) closeSession(session);
        return json(res, 200, { ok: true });
      }
    }

    return json(res, 404, { ok: false, reason: 'unknown-route' });
  });
  server.timeout = 0;
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-chain-discovery-'));
  const port = server.address().port;
  const origin = `http://127.0.0.1:${port}`;
  const descriptor = {
    app: 'vscode-agent-bridge',
    protocolVersion: 1,
    pid: PID_FOR_FILE,
    port,
    origin,
    token: TOKEN,
    workspaceFolders: [ROOT_A],
    ideName: 'VS Code',
    extensionVersion: '0.1.0',
    startedAt: Date.now()
  };
  fs.writeFileSync(path.join(dir, `${PID_FOR_FILE}.json`), JSON.stringify(descriptor), 'utf8');

  function candidatesFor(target, filePath) {
    return [...state.sessions.values()]
      .filter((s) => !s.closed && !s.res.writableEnded && s.agent === target && s.capabilities.includes('insert'))
      .filter((s) => s.workspacePolicy !== 'strict'
        || s.workspaceRoots.some((root) => matchesDirectory(filePath, root)))
      .sort((left, right) => {
        const score = (s) => {
          let best = 0;
          for (const root of s.workspaceRoots) {
            if (matchesDirectory(filePath, root)) {
              best = Math.max(best, normalizePath(root).length);
            }
          }
          return best;
        };
        return score(right) - score(left)
          || right.connectedAt - left.connectedAt
          || (left.sessionId < right.sessionId ? -1 : left.sessionId > right.sessionId ? 1 : 0);
      });
  }

  async function sendReference(target, input) {
    const deliveryTimeoutMs = input.deliveryTimeoutMs ?? 4000;
    const candidateAckTimeoutMs = input.candidateAckTimeoutMs ?? 2000;
    const expiresAt = Date.now() + deliveryTimeoutMs;
    const requestId = input.requestId ?? crypto.randomUUID();
    const candidates = candidatesFor(target, input.filePath);
    if (candidates.length === 0) return { delivered: false, reason: 'no-candidates', attempts: 0 };

    let lastReason;
    let attempts = 0;
    for (const session of candidates) {
      const remaining = expiresAt - Date.now();
      if (remaining <= 0) break;
      attempts += 1;
      const deliveryId = crypto.randomUUID();
      const message = {
        requestId,
        deliveryId,
        expiresAt,
        filePath: input.filePath,
        relativePath: input.relativePath,
        workspaceFolder: input.workspaceFolder,
        ...(input.lineStart !== undefined ? { lineStart: input.lineStart, lineEnd: input.lineEnd } : {}),
        opencodeText: Object.hasOwn(input, 'opencodeText') ? input.opencodeText : `@${input.relativePath}`,
        text: input.text,
        ...(input.nativeReference ? { nativeReference: input.nativeReference } : {})
      };
      state.sentInserts.push(message);
      const outcome = await new Promise((resolve) => {
        const entry = {
          deliveryId,
          requestId,
          sessionId: session.sessionId,
          settled: false,
          resolve,
          timer: null
        };
        entry.timer = setTimeout(() => {
          settlePending(entry, { ok: false, reason: 'timeout', ambiguous: true });
        }, Math.min(remaining, candidateAckTimeoutMs));
        entry.timer.unref?.();
        session.pending.set(deliveryId, entry);
        state.pendingByDeliveryId.set(deliveryId, entry);
        try {
          session.res.write(`event: insert\ndata: ${JSON.stringify(message)}\n\n`);
        } catch {
          settlePending(entry, { ok: false, reason: 'connection-lost', ambiguous: true });
          closeSession(session);
        }
      });
      if (outcome.ok) return { delivered: true, reason: undefined, attempts };
      if (outcome.ambiguous) return { delivered: false, reason: outcome.reason, attempts };
      lastReason = outcome.reason;
    }
    return { delivered: false, reason: lastReason || 'timeout', attempts };
  }

  function activeCount(agent) {
    return [...state.sessions.values()]
      .filter((s) => !s.closed && s.agent === agent && s.capabilities.includes('insert')).length;
  }

  t.after(async () => {
    for (const session of [...state.sessions.values()]) closeSession(session);
    for (const entry of [...state.pendingByDeliveryId.values()]) {
      settlePending(entry, { ok: false, reason: 'disposed', ambiguous: true });
    }
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(() => resolve()));
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  return { server, state, origin, discoveryDir: dir, sendReference, activeCount };
}

/**
 * Runs real index.js apply(ctx, config) over a real node:http server so the
 * exact Host route handlers, deliver adapter, and lifecycle are exercised.
 */
async function startDshHost(t, rawConfig, hostServices = {}) {
  const routes = new Map();
  const registrations = [];
  let effectCleanup = null;
  const fakeCtx = {
    get(name) { return hostServices[name]; },
    webServer: {
      register(options) {
        registrations.push(options);
        routes.set(options.path, options);
        return () => {
          if (routes.get(options.path) === options) routes.delete(options.path);
        };
      }
    },
    effect(fn) {
      effectCleanup = fn();
      return effectCleanup;
    }
  };
  indexModule.apply(fakeCtx, rawConfig);

  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url, 'http://127.0.0.1').pathname;
    const entry = routes.get(pathname);
    if (!entry) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, reason: 'not-found' }));
      return;
    }
    Promise.resolve(entry.handler(req, res)).catch(() => {
      if (!res.writableEnded) res.end();
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;

  let disposed = false;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    try { effectCleanup?.(); } catch { /* ignore */ }
  };
  t.after(async () => {
    dispose();
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(() => resolve()));
  });
  return { origin, routes, registrations, dispose };
}

async function connectBrowser(dshOrigin, { sessionId, root, onInsert }) {
  const controller = new AbortController();
  const url = `${dshOrigin}${ROUTES.events}?sessionId=${encodeURIComponent(sessionId)}&root=${encodeURIComponent(root)}`;
  const response = await fetch(url, {
    headers: { accept: 'text/event-stream' },
    signal: controller.signal
  });
  assert.equal(response.status, 200);

  const sim = {
    sessionId,
    root,
    subscriberId: '',
    inserts: [],
    closed: false,
    async postAck(msg, ok, reason) {
      const res = await fetch(`${dshOrigin}${ROUTES.ack}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          deliveryId: msg.deliveryId,
          requestId: msg.requestId,
          ok,
          ...(reason ? { reason } : {})
        })
      });
      return { status: res.status, body: await res.json() };
    },
    async presence() {
      const res = await fetch(`${dshOrigin}${ROUTES.presence}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ subscriberId: sim.subscriberId })
      });
      return { status: res.status, body: await res.json() };
    },
    async close() {
      if (sim.closed) return;
      sim.closed = true;
      controller.abort();
      try { await sim.done; } catch { /* ignore */ }
    },
    done: null
  };

  let resolveHello;
  sim.hello = new Promise((resolve) => { resolveHello = resolve; });

  sim.done = (async () => {
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let idx = buffer.indexOf('\n\n');
        while (idx !== -1) {
          const frame = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          idx = buffer.indexOf('\n\n');
          let event = 'message';
          const dataLines = [];
          for (const line of frame.split('\n')) {
            if (line.startsWith('event:')) event = line.slice(6).replace(/^ /, '');
            else if (line.startsWith('data:')) dataLines.push(line.slice(5).replace(/^ /, ''));
          }
          if (dataLines.length === 0) continue;
          const payload = JSON.parse(dataLines.join('\n'));
          if (event === 'hello') {
            sim.subscriberId = payload.subscriberId;
            resolveHello(payload);
          } else if (event === 'insert') {
            sim.inserts.push(payload);
            if (onInsert) {
              try {
                await onInsert(payload, sim);
              } catch {
                // Test handler errors surface via missing acks / assertions.
              }
            }
          }
        }
      }
    } catch {
      // Stream aborted or closed.
    }
  })();

  await sim.hello;
  return sim;
}

test('createLifecycle unit semantics: count-driven start/stop, autoConnect:false, dispose unsubscribes', () => {
  function makeFakeBridge(initialCount = 0) {
    let count = initialCount;
    const listeners = new Set();
    return {
      subscriberCount: () => count,
      onDidChangeSubscribers(fn) {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
      setCount(next) {
        count = next;
        for (const fn of [...listeners]) fn(count);
      },
      listenerCount: () => listeners.size
    };
  }

  // 0 -> 1 -> 0 transitions.
  const b1 = makeFakeBridge(0);
  const calls1 = { start: 0, stop: 0 };
  const lc1 = createLifecycle({
    bridge: b1,
    upstream: { start() { calls1.start += 1; }, stop() { calls1.stop += 1; return Promise.resolve(); } }
  });
  lc1.start();
  assert.equal(calls1.start, 0, 'no start with 0 subscribers');
  assert.ok(calls1.stop >= 1, 'initial sync stops idle upstream');
  const stopsBefore = calls1.stop;
  b1.setCount(1);
  assert.equal(calls1.start, 1, 'first subscriber starts upstream');
  assert.equal(calls1.stop, stopsBefore, 'subscriber add does not stop upstream');
  b1.setCount(2);
  assert.ok(calls1.start >= 2, 'upstream start is idempotent');
  b1.setCount(1);
  assert.equal(calls1.stop, stopsBefore, 'dropping 2->1 keeps upstream running');
  b1.setCount(0);
  assert.equal(calls1.stop, stopsBefore + 1, 'last subscriber disconnect stops upstream');
  lc1.dispose();
  const startAfterDispose = calls1.start;
  b1.setCount(1);
  assert.equal(calls1.start, startAfterDispose, 'after dispose subscriber changes never restart upstream');
  assert.equal(b1.listenerCount(), 0, 'dispose unsubscribes listener');
  lc1.dispose(); // idempotent

  // Pre-existing subscribers synced immediately on start().
  const b2 = makeFakeBridge(2);
  let starts2 = 0;
  const lc2 = createLifecycle({
    bridge: b2,
    upstream: { start() { starts2 += 1; }, stop() {} }
  });
  lc2.start();
  assert.equal(starts2, 1, 'lifecycle.start syncs current subscriber count');
  lc2.dispose();

  // autoConnect:false never starts upstream.
  const b3 = makeFakeBridge(0);
  let starts3 = 0;
  const lc3 = createLifecycle({
    bridge: b3,
    upstream: { start() { starts3 += 1; }, stop() {} },
    autoConnect: false
  });
  lc3.start();
  b3.setCount(3);
  assert.equal(starts3, 0);
  lc3.dispose();

  // Debounced stop is cancelled if subscriber re-attaches during window.
  return (async () => {
    const b4 = makeFakeBridge(1);
    let stops4 = 0;
    const lc4 = createLifecycle({
      bridge: b4,
      upstream: { start() {}, stop() { stops4 += 1; } },
      stopDebounceMs: 40
    });
    lc4.start();
    const baseStops = stops4;
    b4.setCount(0);
    assert.equal(stops4, baseStops, 'stop deferred during debounce window');
    b4.setCount(1); // re-attach cancels pending stop
    await delay(70);
    assert.equal(stops4, baseStops, 'cancelled stop never fired');
    b4.setCount(0);
    await delay(70);
    assert.equal(stops4, baseStops + 1, 'debounced stop fires after quiet window');
    lc4.dispose();
  })();
});

test('index.js manifest exports and real-HTTP chain: lifecycle, OpenCode text, focus routing, ack correlation', async (t) => {
  assert.deepEqual(indexModule.inject, ['webServer']);
  assert.equal(typeof indexModule.apply, 'function');

  const vscode = await startFakeVscode(t);
  const host = await startDshHost(t, { discoveryDir: vscode.discoveryDir, autoConnect: true });
  assert.equal(host.registrations.length, 3);
  assert.deepEqual(host.registrations.map((r) => r.path).sort(), [ROUTES.ack, ROUTES.events, ROUTES.presence].sort());
  for (const reg of host.registrations) assert.equal(reg.auth, 'required');
  assert.equal(vscode.activeCount('opencode'), 0);

  // No subscribers initially -> Host does NOT open upstream connection to VS Code.
  await delay(80);
  assert.equal(vscode.state.connectBodies.length, 0);
  assert.equal(vscode.activeCount('dsh'), 0);

  const seenA = [];
  const browserA = await connectBrowser(host.origin, {
    sessionId: 'session-A',
    root: ROOT_A,
    onInsert: async (msg, sim) => {
      seenA.push(msg);
      await sim.postAck(msg, true);
    }
  });
  t.after(() => browserA.close());

  await waitFor(() => vscode.activeCount('dsh') === 1, 2500, 'upstream connected after first subscriber');
  assert.equal(vscode.state.connectBodies.length, 1);
  assert.equal(vscode.state.connectBodies[0].agent, 'dsh');
  assert.equal(vscode.state.connectBodies[0].workspacePolicy, 'any');
  assert.deepEqual(vscode.state.connectBodies[0].capabilities, ['insert']);
  assert.equal(vscode.state.connectBodies[0].protocolVersion, 1);

  // End-to-end happy path: Host maps opencodeText into internal text, drops nativeReference, acks correlate.
  const fileA = path.join(ROOT_A, 'src', 'app.ts');
  const deliveryA = await vscode.sendReference('dsh', {
    filePath: fileA,
    relativePath: 'src/app.ts',
    workspaceFolder: ROOT_A,
    lineStart: 12,
    lineEnd: 30,
    text: `@${fileA}#L12-30`,
    opencodeText: '@src/app.ts#L12-30',
    nativeReference: { mention: `@${fileA}`, label: 'app.ts', lineText: '#L12-30' }
  });
  assert.deepEqual(deliveryA, { delivered: true, reason: undefined, attempts: 1 });
  assert.equal(seenA.length, 1);
  assert.equal(seenA[0].text, '@src/app.ts#L12-30');
  assert.equal('nativeReference' in seenA[0], false);
  assert.equal(typeof seenA[0].expiresAt, 'number');
  assert.equal(vscode.state.receivedAcks.length, 1);
  assert.deepEqual(vscode.state.receivedAcks[0].body, {
    deliveryId: vscode.state.sentInserts[0].deliveryId,
    requestId: seenA[0].requestId,
    ok: true
  });
  assert.notEqual(seenA[0].deliveryId, vscode.state.sentInserts[0].deliveryId, 'bridge uses internal deliveryId and correlates back');
  assert.deepEqual(vscode.state.rejectedAcks, []);

  // Focus routing to browser B: B posts presence -> B receives OpenCode text verbatim.
  const seenB = [];
  const browserB = await connectBrowser(host.origin, {
    sessionId: 'session-B',
    root: ROOT_B,
    onInsert: async (msg, sim) => {
      seenB.push(msg);
      await sim.postAck(msg, true);
    }
  });
  t.after(() => browserB.close());
  await browserB.presence();
  await delay(10);

  const fileB = path.join(ROOT_B, 'lib', 'b.ts');
  const deliveryB = await vscode.sendReference('dsh', {
    filePath: fileB,
    relativePath: 'lib/b.ts',
    workspaceFolder: ROOT_B,
    opencodeText: '@lib/b.ts#L4',
    text: `@${fileB}`,
    nativeReference: { mention: `@${fileB}`, label: 'b.ts', lineText: '' }
  });
  assert.equal(deliveryB.delivered, true);
  assert.equal(seenB.length, 1);
  assert.equal(seenB[0].text, '@lib/b.ts#L4');
  assert.equal('nativeReference' in seenB[0], false);
  assert.equal(seenA.length, 1, 'browser A was not selected while B was focused');

  // Still only ONE upstream DSH session to VS Code despite two browser tabs:
  assert.equal(vscode.activeCount('dsh'), 1);

  // Switch focus back to A (whose root is ROOT_A while workspaceFolder is ROOT_B):
  // cross-workspace target receives the full OpenCode-style path string.
  await browserA.presence();
  await delay(5);
  await browserA.presence();
  const deliveryC = await vscode.sendReference('dsh', {
    filePath: fileB,
    relativePath: 'lib/b.ts',
    workspaceFolder: ROOT_B,
    opencodeText: '@lib/b.ts#L5-8',
    text: `@${fileB}#L5-8`
  });
  assert.equal(deliveryC.delivered, true);
  assert.equal(seenA.length, 2);
  assert.equal(seenA[1].text, `@${fileB}#L5-8`);
  assert.equal(seenB.length, 1);

  // No cross-agent fallback: target 'opencode' has no candidates and never touches DSH.
  const cross = await vscode.sendReference('opencode', {
    filePath: fileB,
    relativePath: 'lib/b.ts',
    workspaceFolder: ROOT_B,
    text: '@lib/b.ts'
  });
  assert.deepEqual(cross, { delivered: false, reason: 'no-candidates', attempts: 0 });
  assert.equal(seenA.length, 2);
  assert.equal(seenB.length, 1);
  assert.deepEqual(vscode.state.rejectedAcks, []);
});

test('index.js chain: workspace match uses opencodeText; cross-workspace/subdir/worktree uses full path string', async (t) => {
  const vscode = await startFakeVscode(t);
  const wtRoot = path.join(ROOT_A, '.agents', 'worktrees', 'feat-x');
  const subDir = path.join(ROOT_A, 'src');
  const sessionInfo = {
    's-ws': { workingDir: ROOT_A, headerCwd: ROOT_A },
    's-wt': { workingDir: wtRoot, headerCwd: ROOT_A },
    's-sub': { workingDir: subDir, headerCwd: subDir }
  };
  const hostServices = {
    sessions: {
      get(id) {
        const info = sessionInfo[id];
        return info ? { id, header: { cwd: info.headerCwd } } : undefined;
      }
    },
    workingDirectory: {
      get(session) { return sessionInfo[session.id]?.workingDir; }
    }
  };
  const host = await startDshHost(t, { discoveryDir: vscode.discoveryDir, autoConnect: true }, hostServices);

  const browsers = {};
  for (const [sessionId, subRoot] of [['s-ws', ROOT_A], ['s-wt', ROOT_A], ['s-sub', subDir]]) {
    const browser = await connectBrowser(host.origin, {
      sessionId,
      root: subRoot, // stale/initial subscriber root; Host workingDirectory must win
      onInsert: async (msg, sim) => sim.postAck(msg, true)
    });
    t.after(() => browser.close());
    await browser.presence();
    browsers[sessionId] = browser;
  }
  await waitFor(() => vscode.activeCount('dsh') === 1, 2500);

  const fileA = path.join(ROOT_A, 'src', 'app.ts');
  async function sendFocused(sessionId, input) {
    await browsers[sessionId].presence(); // lastFocusSeq makes this target strictly first
    const result = await vscode.sendReference('dsh', input);
    assert.deepEqual(result, { delivered: true, reason: undefined, attempts: 1 }, sessionId);
    return browsers[sessionId].inserts.at(-1);
  }

  // Same workspace -> opencodeText verbatim.
  const sameMsg = await sendFocused('s-ws', {
    filePath: fileA,
    relativePath: 'src/app.ts',
    workspaceFolder: ROOT_A,
    lineStart: 12,
    lineEnd: 30,
    opencodeText: '@src/app.ts#L12-30'
  });
  assert.equal(sameMsg.text, '@src/app.ts#L12-30');
  assert.equal('nativeReference' in sameMsg, false);

  // Session moved to worktree while VS Code workspaceFolder is main ROOT_A -> full path.
  const wtCross = await sendFocused('s-wt', {
    filePath: fileA,
    relativePath: 'src/app.ts',
    workspaceFolder: ROOT_A,
    lineStart: 12,
    lineEnd: 30,
    opencodeText: '@src/app.ts#L12-30'
  });
  assert.equal(wtCross.text, `@${fileA}#L12-30`);

  // Session in worktree receiving file inside worktree workspace -> relative again.
  const wtLocalFile = path.join(wtRoot, 'src', 'local.ts');
  const wtLocal = await sendFocused('s-wt', {
    filePath: wtLocalFile,
    relativePath: 'src/local.ts',
    workspaceFolder: wtRoot,
    opencodeText: '@src/local.ts#L4'
  });
  assert.equal(wtLocal.text, '@src/local.ts#L4');

  // Session cwd is a subdirectory of VS Code workspaceFolder -> NOT same workspace -> full path.
  const subCross = await sendFocused('s-sub', {
    filePath: fileA,
    relativePath: 'src/app.ts',
    workspaceFolder: ROOT_A,
    lineStart: 7,
    lineEnd: 7,
    opencodeText: '@src/app.ts#L7'
  });
  assert.equal(subCross.text, `@${fileA}#L7`);

  // No-selection cross-workspace -> no #L suffix.
  const noLine = await sendFocused('s-wt', {
    filePath: fileA,
    relativePath: 'src/app.ts',
    workspaceFolder: ROOT_A,
    opencodeText: '@src/app.ts'
  });
  assert.equal(noLine.text, `@${fileA}`);
  assert.deepEqual(vscode.state.rejectedAcks, []);
});

test('index.js chain: workspace fallbacks and root-empty full path safety', async (t) => {
  const vscode = await startFakeVscode(t);
  const sessionInfo = {
    's-hdr': { workingDir: undefined, headerCwd: ROOT_A },
    's-throw-wd': { workingDir: undefined, headerCwd: ROOT_A, throwWd: true }
  };
  const hostServices = {
    sessions: {
      get(id) {
        const info = sessionInfo[id];
        return info ? { id, header: { cwd: info.headerCwd } } : undefined;
      }
    },
    workingDirectory: {
      get(session) {
        if (sessionInfo[session.id]?.throwWd) throw new Error('wd boom');
        return sessionInfo[session.id]?.workingDir;
      }
    }
  };
  const host = await startDshHost(t, { discoveryDir: vscode.discoveryDir, autoConnect: true }, hostServices);

  // workingDirectory undefined -> header.cwd (ROOT_A) used for workspace match.
  const hdrBrowser = await connectBrowser(host.origin, {
    sessionId: 's-hdr',
    root: ROOT_A,
    onInsert: async (msg, sim) => sim.postAck(msg, true)
  });
  t.after(() => hdrBrowser.close());

  // workingDirectory throws -> safeInvoke catches and header.cwd used.
  const throwBrowser = await connectBrowser(host.origin, {
    sessionId: 's-throw-wd',
    root: ROOT_A,
    onInsert: async (msg, sim) => sim.postAck(msg, true)
  });
  t.after(() => throwBrowser.close());

  // Session unknown to sessions/workingDirectory AND root='' -> workspace unknown -> full path safety.
  const emptyRootBrowser = await connectBrowser(host.origin, {
    sessionId: 's-unknown-empty-root',
    root: '',
    onInsert: async (msg, sim) => sim.postAck(msg, true)
  });
  t.after(() => emptyRootBrowser.close());
  await waitFor(() => vscode.activeCount('dsh') === 1, 2500);

  const fileA = path.join(ROOT_A, 'lib', 'f.ts');
  await hdrBrowser.presence();
  assert.equal((await vscode.sendReference('dsh', {
    filePath: fileA, relativePath: 'lib/f.ts', workspaceFolder: ROOT_A, opencodeText: '@lib/f.ts#L9'
  })).delivered, true);
  assert.equal(hdrBrowser.inserts.at(-1).text, '@lib/f.ts#L9', 'header.cwd fallback matches workspaceFolder');

  await throwBrowser.presence();
  assert.equal((await vscode.sendReference('dsh', {
    filePath: fileA, relativePath: 'lib/f.ts', workspaceFolder: ROOT_A, opencodeText: '@lib/f.ts#L9'
  })).delivered, true);
  assert.equal(throwBrowser.inserts.at(-1).text, '@lib/f.ts#L9', 'throwing workingDirectory falls back to header.cwd');

  await emptyRootBrowser.presence();
  assert.equal((await vscode.sendReference('dsh', {
    filePath: fileA, relativePath: 'lib/f.ts', workspaceFolder: ROOT_A, opencodeText: '@lib/f.ts#L9'
  })).delivered, true);
  assert.equal(emptyRootBrowser.inserts.at(-1).text, `@${fileA}#L9`, 'unknown session workspace safely uses full path');
  assert.deepEqual(vscode.state.rejectedAcks, []);
});

test('index.js chain: per-candidate path text recomputed on busy retry and presence switch between two sessions', async (t) => {
  const vscode = await startFakeVscode(t);
  const otherRoot = path.join(path.dirname(ROOT_A), 'other-ws-root-dsh-vsc');
  const sessionInfo = {
    's-a': { workingDir: ROOT_A, headerCwd: ROOT_A },
    's-b': { workingDir: otherRoot, headerCwd: otherRoot }
  };
  const hostServices = {
    sessions: {
      get(id) {
        const info = sessionInfo[id];
        return info ? { id, header: { cwd: info.headerCwd } } : undefined;
      }
    },
    workingDirectory: {
      get(session) { return sessionInfo[session.id]?.workingDir; }
    }
  };
  const host = await startDshHost(t, { discoveryDir: vscode.discoveryDir, autoConnect: true }, hostServices);
  const fileA = path.join(ROOT_A, 'lib', 'f.ts');

  // Only A and B subscribers exist on this Host:
  // s-b (workspace = otherRoot, mismatch -> full path) preferred and nacks busy;
  // s-a (workspace = ROOT_A, match -> relative) retried and gets A's relative text.
  let bBehavior = 'busy';
  const seenB = [];
  const seenA = [];
  const browserB = await connectBrowser(host.origin, {
    sessionId: 's-b',
    root: otherRoot,
    onInsert: async (msg, sim) => {
      seenB.push(msg);
      await sim.postAck(msg, bBehavior !== 'busy', bBehavior === 'busy' ? 'busy' : undefined);
    }
  });
  const browserA = await connectBrowser(host.origin, {
    sessionId: 's-a',
    root: ROOT_A,
    onInsert: async (msg, sim) => { seenA.push(msg); await sim.postAck(msg, true); }
  });
  t.after(() => { browserB.close(); browserA.close(); });

  await browserB.presence();
  const delivered = await vscode.sendReference('dsh', {
    filePath: fileA, relativePath: 'lib/f.ts', workspaceFolder: ROOT_A, opencodeText: '@lib/f.ts#L11'
  });
  assert.deepEqual(delivered, { delivered: true, reason: undefined, attempts: 1 });
  assert.equal(seenB.length, 1);
  assert.equal(seenA.length, 1);
  assert.equal(seenB[0].text, `@${fileA}#L11`, 'preferred B got B-specific full path before nacking busy');
  assert.equal(seenA[0].text, '@lib/f.ts#L11', 'retried A got A-specific relative path recomputed for A');

  // Switch presence to A without reconnecting: A receives relative text directly, B untouched.
  bBehavior = 'ok';
  await browserA.presence();
  assert.equal((await vscode.sendReference('dsh', {
    filePath: fileA, relativePath: 'lib/f.ts', workspaceFolder: ROOT_A, opencodeText: '@lib/f.ts#L12'
  })).delivered, true);
  assert.equal(seenA.at(-1).text, '@lib/f.ts#L12');
  assert.equal(seenB.length, 1, 'A focused session received; B did not get another insert');
  assert.deepEqual(vscode.state.rejectedAcks, []);
});

test('index.js chain: missing or blank opencodeText refuses non-ambiguously without delivery or text fallback', async (t) => {
  const vscode = await startFakeVscode(t);
  const host = await startDshHost(t, { discoveryDir: vscode.discoveryDir, autoConnect: true });

  const browserSeen = [];
  const browser = await connectBrowser(host.origin, {
    sessionId: 'session-no-opencode',
    root: ROOT_A,
    onInsert: async (msg, sim) => {
      browserSeen.push(msg);
      await sim.postAck(msg, true);
    }
  });
  t.after(() => browser.close());
  await browser.presence();
  await waitFor(() => vscode.activeCount('dsh') === 1, 2500, 'upstream connected');

  const fileA = path.join(ROOT_A, 'src', 'a.ts');
  const cases = [
    { label: 'missing field on wire (JSON drops undefined)', opencodeText: undefined },
    { label: 'empty string', opencodeText: '' },
    { label: 'whitespace only', opencodeText: '   ' }
  ];
  for (const item of cases) {
    const result = await vscode.sendReference('dsh', {
      filePath: fileA,
      relativePath: 'src/a.ts',
      workspaceFolder: ROOT_A,
      lineStart: 3,
      lineEnd: 3,
      opencodeText: item.opencodeText,
      text: `@${fileA}#L3`,
      nativeReference: { mention: `@${fileA}`, label: 'a.ts', lineText: '#L3' }
    });
    assert.deepEqual(result, { delivered: false, reason: 'refused', attempts: 1 }, item.label);
  }

  await delay(50);
  assert.equal(browserSeen.length, 0, 'refused messages never reach browser subscribers');
  assert.equal(vscode.state.receivedAcks.length, cases.length);
  for (const ack of vscode.state.receivedAcks) {
    assert.equal(typeof ack.body.deliveryId, 'string');
    assert.equal(typeof ack.body.requestId, 'string');
    assert.deepEqual(ack.body, {
      deliveryId: ack.body.deliveryId,
      requestId: ack.body.requestId,
      ok: false,
      reason: 'refused',
      ambiguous: false
    });
  }
  assert.deepEqual(vscode.state.rejectedAcks, []);
});

test('index.js chain: non-ambiguous busy retries next browser internally; ambiguous client-error and timeout stop', async (t) => {
  const vscode = await startFakeVscode(t);
  const host = await startDshHost(t, { discoveryDir: vscode.discoveryDir, autoConnect: true });

  let behaviorA = 'ok';
  let behaviorB = 'busy';
  const seenA = [];
  const seenB = [];

  async function runBehavior(behavior, msg, sim) {
    if (behavior === 'ok') await sim.postAck(msg, true);
    else if (behavior === 'busy') await sim.postAck(msg, false, 'busy');
    else if (behavior === 'unknown') await sim.postAck(msg, false, 'client-error');
    else if (behavior === 'silent') { /* do not ack */ }
  }

  const browserA = await connectBrowser(host.origin, {
    sessionId: 'session-A2',
    root: ROOT_A,
    onInsert: async (msg, sim) => {
      seenA.push(msg);
      await runBehavior(behaviorA, msg, sim);
    }
  });
  t.after(() => browserA.close());
  await browserA.presence();

  const browserB = await connectBrowser(host.origin, {
    sessionId: 'session-B2',
    root: ROOT_B,
    onInsert: async (msg, sim) => {
      seenB.push(msg);
      await runBehavior(behaviorB, msg, sim);
    }
  });
  t.after(() => browserB.close());
  await browserB.presence(); // B is preferred first candidate
  await delay(10);

  const fileB = path.join(ROOT_B, 'src', 'x.ts');
  const payload = {
    filePath: fileB,
    relativePath: 'src/x.ts',
    workspaceFolder: ROOT_B,
    opencodeText: '@src/x.ts#L2',
    text: `@${fileB}`,
    nativeReference: { mention: `@${fileB}`, label: 'x.ts', lineText: '' },
    deliveryTimeoutMs: 4000,
    candidateAckTimeoutMs: 3000
  };

  // 1. B busy -> bridge tries A internally -> VS Code sees ONE ok:true ack with A's deliveryId.
  const beforeAcks = vscode.state.receivedAcks.length;
  const rBusy = await vscode.sendReference('dsh', payload);
  assert.deepEqual(rBusy, { delivered: true, reason: undefined, attempts: 1 });
  assert.equal(seenB.length, 1);
  assert.equal(seenA.length, 1);
  assert.equal(vscode.state.receivedAcks.length, beforeAcks + 1, 'VS Code received only the final ok ack');
  const upstreamMsg1 = vscode.state.sentInserts.at(-1);
  assert.deepEqual(vscode.state.receivedAcks.at(-1).body, {
    deliveryId: upstreamMsg1.deliveryId,
    requestId: upstreamMsg1.requestId,
    ok: true
  });
  assert.notEqual(seenB[0].deliveryId, seenA[0].deliveryId, 'each internal candidate gets its own deliveryId');

  // 2. Ambiguous client-error from B stops loop: A is NOT tried; VS Code gets client-error ambiguous:true.
  behaviorB = 'unknown';
  seenA.length = 0;
  seenB.length = 0;
  const rPartial = await vscode.sendReference('dsh', payload);
  assert.deepEqual(rPartial, { delivered: false, reason: 'client-error', attempts: 1 });
  assert.equal(seenB.length, 1);
  assert.equal(seenA.length, 0, 'A must not receive ambiguous-failure retry');
  const upstreamMsg2 = vscode.state.sentInserts.at(-1);
  assert.deepEqual(vscode.state.receivedAcks.at(-1).body, {
    deliveryId: upstreamMsg2.deliveryId,
    requestId: upstreamMsg2.requestId,
    ok: false,
    reason: 'client-error',
    ambiguous: true
  });

  // 3. Focus A and make A silent: bridge per-attempt timer (1500ms default) beats server 1800ms candidate timer.
  await browserA.presence();
  await delay(10);
  behaviorA = 'silent';
  seenA.length = 0;
  seenB.length = 0;
  const rTimeout = await vscode.sendReference('dsh', {
    ...payload,
    deliveryTimeoutMs: 2500,
    candidateAckTimeoutMs: 1900
  });
  assert.equal(rTimeout.delivered, false);
  assert.equal(rTimeout.reason, 'timeout');
  assert.equal(seenA.length, 1);
  assert.equal(seenB.length, 0);
  const upstreamMsg3 = vscode.state.sentInserts.at(-1);
  assert.deepEqual(vscode.state.receivedAcks.at(-1).body, {
    deliveryId: upstreamMsg3.deliveryId,
    requestId: upstreamMsg3.requestId,
    ok: false,
    reason: 'timeout',
    ambiguous: true
  });
  assert.deepEqual(vscode.state.rejectedAcks, [], 'no upstream ack ever rejected with 400/404');
});

test('index.js chain: last subscriber disconnect stops upstream; reconnect on new subscriber; dispose cleans all', async (t) => {
  const vscode = await startFakeVscode(t);
  const host = await startDshHost(t, { discoveryDir: vscode.discoveryDir });

  const b1 = await connectBrowser(host.origin, { sessionId: 'flap-1', root: ROOT_A });
  assert.equal(b1.subscriberId.length > 0, true);
  await waitFor(() => vscode.activeCount('dsh') === 1, 2500, 'upstream up with subscriber 1');

  await b1.close();
  await waitFor(() => vscode.activeCount('dsh') === 0, 2500, 'upstream stopped when last subscriber left');
  assert.ok(vscode.state.disconnects.length >= 1, 'graceful /v1/disconnect sent on subscriber-driven stop');

  // Re-attach subscriber -> upstream starts again.
  const b2 = await connectBrowser(host.origin, { sessionId: 'flap-2', root: ROOT_B });
  await waitFor(() => vscode.activeCount('dsh') === 1, 2500, 'upstream restarted on new subscriber');

  // Host plugin effect cleanup: disposes routes, stops upstream, closes browser SSE.
  host.dispose();
  host.dispose(); // idempotent
  assert.equal(host.routes.size, 0, 'all internal routes unregistered');
  await waitFor(() => vscode.activeCount('dsh') === 0, 2500, 'upstream stopped on plugin cleanup');
  await b2.close();
});

test('index.js config autoConnect:false never connects upstream even with browser subscribers', async (t) => {
  const vscode = await startFakeVscode(t);
  const host = await startDshHost(t, { discoveryDir: vscode.discoveryDir, autoConnect: false });

  const browser = await connectBrowser(host.origin, {
    sessionId: 'manual-mode',
    root: ROOT_A,
    onInsert: async (msg, sim) => sim.postAck(msg, true)
  });
  t.after(() => browser.close());
  assert.ok(browser.subscriberId);
  await delay(150);
  assert.equal(vscode.state.connectBodies.length, 0);
  assert.equal(vscode.activeCount('dsh'), 0);

  // Internal route handlers are still mounted and functional via bridge direct notify? No public notify HTTP route:
  const notifyHttp = await fetch(`${host.origin}/my-vscode-agent-bridge/notify`, { method: 'POST' });
  assert.equal(notifyHttp.status, 404);
  const healthHttp = await fetch(`${host.origin}/dsh-vscode-connector/health`);
  assert.equal(healthHttp.status, 404);

  host.dispose();
});

test('bridge internal HTTP routes in chain never expose anonymous notify/health endpoints', async (t) => {
  const bridge = createBridge();
  const server = http.createServer((req, res) => {
    const p = new URL(req.url, 'http://127.0.0.1').pathname;
    if (p === ROUTES.events) return bridge.handleEventsRequest(req, res);
    if (p === ROUTES.ack) return bridge.handleAckRequest(req, res);
    if (p === ROUTES.presence) return bridge.handlePresenceRequest(req, res);
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(async () => {
    bridge.dispose();
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  assert.equal((await fetch(`${origin}/dsh-vscode-connector/notify`, { method: 'POST' })).status, 404);
  assert.equal((await fetch(`${origin}/dsh-vscode-connector/health`)).status, 404);
});
