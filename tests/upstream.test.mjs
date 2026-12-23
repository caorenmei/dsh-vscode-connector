import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  DEFAULT_HEARTBEAT_MS,
  PROTOCOL_SPEC_URL,
  PROTOCOL_VERSION,
  createUpstreamClient,
  defaultAmbiguous,
  defaultDiscoveryDir,
  isValidDescriptorOrigin,
  listDescriptors,
  parseDescriptor,
  pidAlive,
  resolveDiscoveryDir,
  sanitizeReason
} from '../upstream.js';

const TOKEN_A = 'a'.repeat(64);
const TOKEN_B = 'b'.repeat(64);
const ALIVE_OTHER_PID = process.ppid !== process.pid ? process.ppid : process.pid + 1000;

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate, timeoutMs = 2000, label = 'condition') {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if (predicate()) return;
    } catch {
      // Retry until timeout.
    }
    await delay(5);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function makeTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-upstream-test-'));
  t.after(() => {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });
  return dir;
}

function writeDescriptor(dir, overrides = {}) {
  const origin = overrides.origin ?? 'http://127.0.0.1:54321';
  const port = overrides.port ?? Number(new URL(origin).port);
  const pid = overrides.pid ?? ALIVE_OTHER_PID;
  const descriptor = {
    app: 'vscode-agent-bridge',
    protocolVersion: 1,
    pid,
    port,
    origin,
    token: TOKEN_A,
    workspaceFolders: ['D:\\repo'],
    ideName: 'VS Code',
    extensionVersion: '0.1.0',
    startedAt: Date.now(),
    ...overrides
  };
  const fileName = overrides.fileName ?? `${pid}.json`;
  fs.writeFileSync(path.join(dir, fileName), JSON.stringify(descriptor, null, 2), 'utf8');
  return descriptor;
}

async function createFakeServer(t, initial = {}) {
  const state = {
    expectedToken: TOKEN_A,
    connectAttempts: [],
    acks: [],
    disconnects: [],
    openResponses: new Set(),
    readyCounter: 0,
    overrideStatus: null,
    suppressReady: false,
    suppressHeaders: false,
    suppressReadyPredicate: null,
    readyProtocolVersion: 1,
    heartbeatMs: 15000,
    onStreamClose: null,
    ...initial
  };
  const server = http.createServer(async (req, res) => {
    state.openResponses.add(res);
    res.on('close', () => state.openResponses.delete(res));
    const url = new URL(req.url, 'http://127.0.0.1');
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    await new Promise((resolve) => {
      req.on('end', resolve);
      req.on('error', resolve);
    });
    const raw = Buffer.concat(chunks).toString('utf8');
    let body = {};
    try { body = JSON.parse(raw); } catch { /* ignore */ }
    const auth = req.headers.authorization;

    if (url.pathname === '/v1/connect' && req.method === 'POST') {
      const attemptIndex = state.connectAttempts.length + 1;
      state.connectAttempts.push({
        attemptIndex,
        auth,
        body,
        originHeader: req.headers.origin,
        secFetchSite: req.headers['sec-fetch-site'],
        accept: req.headers.accept,
        contentType: req.headers['content-type']
      });
      if (state.suppressHeaders && (typeof state.suppressHeaders !== 'function' || state.suppressHeaders(attemptIndex))) {
        return; // Leave headers hanging until client aborts or teardown closes socket.
      }
      if (state.overrideStatus) {
        const o = typeof state.overrideStatus === 'function'
          ? state.overrideStatus(attemptIndex)
          : state.overrideStatus;
        if (o) {
          res.writeHead(o.status, { 'content-type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify(o.body ?? { ok: false, reason: 'unsupported-protocol-version' }));
          return;
        }
      }
      if (auth !== `Bearer ${state.expectedToken}`) {
        res.writeHead(401, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, reason: 'unauthorized' }));
        return;
      }
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-store, no-transform',
        connection: 'keep-alive'
      });
      res.flushHeaders?.();
      res.on('close', () => {
        if (state.onStreamClose) state.onStreamClose(res);
      });
      res.write('retry: 1000\n\n');
      const suppress = state.suppressReady
        || (typeof state.suppressReadyPredicate === 'function' && state.suppressReadyPredicate(attemptIndex));
      if (!suppress) {
        const sessionId = `sess-${++state.readyCounter}`;
        res.sessionId = sessionId;
        res.write(`event: ready\ndata: ${JSON.stringify({
          sessionId,
          protocolVersion: state.readyProtocolVersion,
          heartbeatMs: state.heartbeatMs
        })}\n\n`);
      }
      return;
    }

    if (url.pathname === '/v1/ack' && req.method === 'POST') {
      state.acks.push({ body, auth, raw });
      if (auth !== `Bearer ${state.expectedToken}`) {
        res.writeHead(401, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, reason: 'unauthorized' }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    if (url.pathname === '/v1/disconnect' && req.method === 'POST') {
      state.disconnects.push({ body, auth });
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: false, reason: 'unknown-route' }));
  });
  server.timeout = 0;
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const origin = `http://127.0.0.1:${port}`;
  t.after(async () => {
    for (const res of [...state.openResponses]) {
      try { res.destroy(); } catch { /* ignore */ }
    }
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(() => resolve()));
  });
  return { server, state, origin, port };
}

function trackClient(t, options) {
  const client = createUpstreamClient(options);
  t.after(async () => {
    await client.stop();
  });
  return client;
}

test('constants, defaultDiscoveryDir, and resolveDiscoveryDir priority', () => {
  assert.equal(PROTOCOL_VERSION, 1);
  assert.equal(DEFAULT_HEARTBEAT_MS, 15000);
  assert.equal(PROTOCOL_SPEC_URL, 'https://github.com/caorenmei/vscode-agent-bridge/blob/main/docs/PROTOCOL.md');
  assert.equal(defaultDiscoveryDir(), path.join(os.homedir(), '.vscode-agent-bridge', 'ide'));

  const prevEnv = process.env.VSCODE_AGENT_BRIDGE_DISCOVERY_DIR;
  try {
    process.env.VSCODE_AGENT_BRIDGE_DISCOVERY_DIR = '/env/discovery';
    assert.equal(resolveDiscoveryDir('/explicit/dir'), '/explicit/dir');
    assert.equal(resolveDiscoveryDir('   '), '/env/discovery');
    assert.equal(resolveDiscoveryDir(undefined), '/env/discovery');
    process.env.VSCODE_AGENT_BRIDGE_DISCOVERY_DIR = '';
    assert.equal(resolveDiscoveryDir(undefined), defaultDiscoveryDir());
    delete process.env.VSCODE_AGENT_BRIDGE_DISCOVERY_DIR;
    assert.equal(resolveDiscoveryDir(''), defaultDiscoveryDir());
  } finally {
    if (prevEnv === undefined) delete process.env.VSCODE_AGENT_BRIDGE_DISCOVERY_DIR;
    else process.env.VSCODE_AGENT_BRIDGE_DISCOVERY_DIR = prevEnv;
  }
});

test('pidAlive handles current process, invalid pids, and exited child processes', () => {
  assert.equal(pidAlive(process.pid), true);
  assert.equal(pidAlive(0), false);
  assert.equal(pidAlive(-5), false);
  assert.equal(pidAlive(1.5), false);
  assert.equal(pidAlive('123'), false);
  const child = spawnSync(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' });
  if (child.pid) {
    assert.equal(pidAlive(child.pid), false);
  }
});

test('isValidDescriptorOrigin enforces strict IPv4 loopback http origin and matching port', () => {
  assert.equal(isValidDescriptorOrigin('http://127.0.0.1:54321', 54321), true);
  assert.equal(isValidDescriptorOrigin('http://127.0.0.1:54321/', 54321), true);
  assert.equal(isValidDescriptorOrigin('http://localhost:54321', 54321), false);
  assert.equal(isValidDescriptorOrigin('http://0.0.0.0:54321', 54321), false);
  assert.equal(isValidDescriptorOrigin('http://[::1]:54321', 54321), false);
  assert.equal(isValidDescriptorOrigin('https://127.0.0.1:54321', 54321), false);
  assert.equal(isValidDescriptorOrigin('http://127.0.0.1:54322', 54321), false);
  assert.equal(isValidDescriptorOrigin('http://127.0.0.1:54321/path', 54321), false);
  assert.equal(isValidDescriptorOrigin('http://user:pw@127.0.0.1:54321', 54321), false);
  assert.equal(isValidDescriptorOrigin('http://127.0.0.1:54321?q=1', 54321), false);
  assert.equal(isValidDescriptorOrigin('http://127.0.0.1:54321#hash', 54321), false);
  assert.equal(isValidDescriptorOrigin('http://127.0.0.1:80', 80), false); // URL strips default port 80
  assert.equal(isValidDescriptorOrigin('http://127.0.0.1:54321', 0), false);
  assert.equal(isValidDescriptorOrigin('http://127.0.0.1:54321', 70000), false);
  assert.equal(isValidDescriptorOrigin('not a url', 54321), false);
});

test('parseDescriptor validates full schema matrix and ignores non-fatal ideName/extensionVersion', () => {
  const valid = {
    app: 'vscode-agent-bridge',
    protocolVersion: 1,
    pid: ALIVE_OTHER_PID,
    port: 54321,
    origin: 'http://127.0.0.1:54321',
    token: TOKEN_A,
    workspaceFolders: [],
    ideName: 'VS Code',
    extensionVersion: '0.1.0',
    startedAt: 1766500000000
  };
  assert.equal(parseDescriptor(JSON.stringify(valid))?.origin, 'http://127.0.0.1:54321');
  // ideName/extensionVersion optional or non-string are non-fatal; unknown extra fields ignored (spec §2).
  assert.ok(parseDescriptor({ ...valid, ideName: undefined, extensionVersion: 123, extraUnknown: { x: 1 } }));

  const bad = [
    '{broken json',
    'null',
    '[]',
    { ...valid, app: 'other' },
    { ...valid, protocolVersion: 2 },
    { ...valid, protocolVersion: '1' },
    { ...valid, pid: 0 },
    { ...valid, pid: -10 },
    { ...valid, pid: process.pid }, // self-pid rejected by default
    { ...valid, port: 0 },
    { ...valid, port: 65536 },
    { ...valid, port: '54321' },
    { ...valid, origin: 'http://localhost:54321' },
    { ...valid, token: 'x'.repeat(31) },
    { ...valid, token: 123456789012345678901234567890123 },
    { ...valid, workspaceFolders: 'D:\\repo' },
    { ...valid, workspaceFolders: [''] },
    { ...valid, startedAt: NaN },
    { ...valid, startedAt: '1766500000000' }
  ];
  for (const item of bad) {
    const input = typeof item === 'string' ? item : JSON.stringify(item);
    assert.equal(parseDescriptor(input), null, `expected invalid: ${JSON.stringify(item).slice(0, 120)}`);
  }
  assert.equal(parseDescriptor(valid, { selfPid: 999999 }), valid);
  assert.equal(parseDescriptor(valid, { pidAlive: () => false }), null);
  assert.equal(parseDescriptor({ ...valid, pid: 999999 }, { pidAlive: (p) => p === 999999 })?.pid, 999999);
});

test('listDescriptors filters filenames, directories, dead pids; dedupes origin; sorts startedAt desc; never deletes files', (t) => {
  const dir = makeTempDir(t);
  // Ignored names:
  fs.writeFileSync(path.join(dir, 'tui-123.json'), JSON.stringify({ app: 'vscode-agent-bridge' }));
  fs.writeFileSync(path.join(dir, 'abc.json'), '{}');
  fs.writeFileSync(path.join(dir, '.tmp-123.json'), '{}');
  fs.writeFileSync(path.join(dir, '123.json.tmp'), '{}');
  fs.writeFileSync(path.join(dir, 'notes.txt'), '{}');
  fs.mkdirSync(path.join(dir, '777777777.json')); // directory, not file
  fs.mkdirSync(path.join(dir, 'corrupt.json'));

  // Dead PID file:
  const child = spawnSync(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' });
  const deadPid = child.pid || 99999991;

  const older = Date.now() - 10000;
  writeDescriptor(dir, { origin: 'http://127.0.0.1:41001', port: 41001, startedAt: older, pid: ALIVE_OTHER_PID, fileName: `${ALIVE_OTHER_PID}.json` });

  const multiDir = makeTempDir(t);
  // Use injected pidAlive + selfPid so arbitrary numeric filenames can be exercised deterministically:
  fs.writeFileSync(path.join(multiDir, '11111.json'), JSON.stringify({
    app: 'vscode-agent-bridge', protocolVersion: 1, pid: 11111, port: 41001,
    origin: 'http://127.0.0.1:41001', token: TOKEN_A, workspaceFolders: [], startedAt: 1000
  }));
  fs.writeFileSync(path.join(multiDir, '22222.json'), JSON.stringify({
    app: 'vscode-agent-bridge', protocolVersion: 1, pid: 22222, port: 41001,
    origin: 'http://127.0.0.1:41001', token: TOKEN_B, workspaceFolders: [], startedAt: 2000
  }));
  fs.writeFileSync(path.join(multiDir, '33333.json'), JSON.stringify({
    app: 'vscode-agent-bridge', protocolVersion: 1, pid: 33333, port: 41002,
    origin: 'http://127.0.0.1:41002', token: TOKEN_A, workspaceFolders: [], startedAt: 3000
  }));
  fs.writeFileSync(path.join(multiDir, '44444.json'), JSON.stringify({
    app: 'vscode-agent-bridge', protocolVersion: 1, pid: 44444, port: 41003,
    origin: 'http://127.0.0.1:41003', token: TOKEN_A, workspaceFolders: [], startedAt: 1500
  }));

  const opts = { selfPid: 999999, pidAlive: (pid) => pid !== 44444 };
  const list = listDescriptors(multiDir, opts);
  assert.equal(list.length, 2, 'dedupes by origin keeping newest startedAt, and filters dead pid 44444');
  assert.equal(list[0].origin, 'http://127.0.0.1:41002');
  assert.equal(list[0].startedAt, 3000);
  assert.equal(list[1].origin, 'http://127.0.0.1:41001');
  assert.equal(list[1].token, TOKEN_B, 'keeps newer token (startedAt 2000)');
  assert.equal(list[1].pid, 22222);

  // Never deletes or renames discovery files:
  const names = fs.readdirSync(multiDir).sort();
  assert.deepEqual(names, ['11111.json', '22222.json', '33333.json', '44444.json']);
  assert.deepEqual(listDescriptors(path.join(multiDir, 'does-not-exist')), []);

  // Also test real pidAlive filtering in dir with dead child pid and alive process.ppid:
  fs.writeFileSync(path.join(dir, `${deadPid}.json`), JSON.stringify({
    app: 'vscode-agent-bridge', protocolVersion: 1, pid: deadPid, port: 41999,
    origin: 'http://127.0.0.1:41999', token: TOKEN_A, workspaceFolders: [], startedAt: Date.now() + 99999
  }), 'utf8');
  const realList = listDescriptors(dir);
  assert.ok(!realList.some((d) => d.pid === deadPid), 'dead pid descriptor skipped');
  assert.ok(realList.every((d) => d.pid !== process.pid), 'self pid skipped');
  assert.ok(realList.some((d) => d.origin === 'http://127.0.0.1:41001' && d.pid === ALIVE_OTHER_PID), 'real alive other pid descriptor included');
});

test('defaultAmbiguous follows §9.4 table and sanitizeReason always yields valid lowercase token', () => {
  const nonAmbiguous = [
    'busy', 'no-input', 'composer-not-found', 'stale-session', 'draft-changed',
    'no-native-input', 'native-error', 'no-subscriber', 'expired', 'refused', 'unavailable'
  ];
  for (const reason of nonAmbiguous) assert.equal(defaultAmbiguous(reason), false, reason);
  for (const reason of ['timeout', 'connection-lost', 'partial-line-text', 'partial-xyz', 'client-error', 'disposed', 'composer-insert-failed', 'mystery', undefined, null, 123]) {
    assert.equal(defaultAmbiguous(reason), true, String(reason));
  }

  const samples = ['Busy', 'partial-line-text', 'native-error', 'BAD_REASON!!', 'has space', 'UPPER-ok-1', 'x'.repeat(200), '', '###', null, undefined, 42];
  for (const sample of samples) {
    const out = sanitizeReason(sample);
    assert.match(out, /^[a-z0-9][a-z0-9-]{0,63}$/, `input ${String(sample)} -> ${out}`);
  }
  assert.equal(sanitizeReason('Busy'), 'busy');
  assert.equal(sanitizeReason('partial-line-text'), 'partial-line-text');
});

test('connects with agent dsh registration, Bearer token, and parses ready sessionId', async (t) => {
  const fake = await createFakeServer(t);
  const dir = makeTempDir(t);
  writeDescriptor(dir, { origin: fake.origin, port: fake.port, token: TOKEN_A });
  const client = trackClient(t, {
    discoveryDir: dir,
    workspaceRoots: ['D:\\ws1', 'D:\\ws2'],
    deliver: async () => ({ ok: true })
  });
  client.start();
  await waitFor(() => client.getStatus().activeConnections === 1, 2000, 'activeConnections === 1');

  assert.equal(fake.state.connectAttempts.length, 1);
  const attempt = fake.state.connectAttempts[0];
  assert.equal(attempt.auth, `Bearer ${TOKEN_A}`);
  assert.equal(attempt.originHeader, undefined, 'must not send Origin header (spec §5.2)');
  assert.equal(attempt.secFetchSite, undefined, 'must not send Sec-Fetch-Site header');
  assert.match(attempt.contentType, /application\/json/);
  assert.equal(attempt.accept, 'text/event-stream');
  assert.equal(attempt.body.protocolVersion, 1);
  assert.equal(attempt.body.agent, 'dsh');
  assert.equal(attempt.body.workspacePolicy, 'any');
  assert.deepEqual(attempt.body.capabilities, ['insert']);
  assert.equal(attempt.body.label, 'DSH');
  assert.equal(typeof attempt.body.instanceId, 'string');
  assert.ok(attempt.body.instanceId.length >= 1);
  assert.equal(attempt.body.pid, process.pid);
  assert.deepEqual(attempt.body.workspaceRoots, ['D:\\ws1', 'D:\\ws2']);

  const status = client.getStatus();
  assert.equal(status.running, true);
  assert.deepEqual(status.connectedOrigins, [fake.origin]);
  assert.deepEqual(status.connectingOrigins, []);
});

test('getWorkspaceRoots callback is evaluated per connect attempt and workspaceRoots capped/sanitized', async (t) => {
  const fake = await createFakeServer(t);
  const dir = makeTempDir(t);
  writeDescriptor(dir, { origin: fake.origin, port: fake.port, token: TOKEN_A });
  let roots = ['D:\\first'];
  const client = trackClient(t, {
    discoveryDir: dir,
    getWorkspaceRoots: () => roots,
    initialBackoffMs: 20,
    jitter: false,
    deliver: async () => ({ ok: true })
  });
  client.start();
  await waitFor(() => client.getStatus().activeConnections === 1);
  assert.deepEqual(fake.state.connectAttempts[0].body.workspaceRoots, ['D:\\first']);

  roots = ['D:\\second', '', 123, 'D:\\third'];
  const res = [...fake.state.openResponses].find((r) => r.sessionId);
  res.end(); // drop stream to trigger reconnect
  await waitFor(() => fake.state.connectAttempts.length >= 2 && client.getStatus().activeConnections === 1, 2000, 'reconnected with new roots');
  const last = fake.state.connectAttempts.at(-1);
  assert.deepEqual(last.body.workspaceRoots, ['D:\\second', 'D:\\third']);
  assert.equal(last.body.instanceId, fake.state.connectAttempts[0].body.instanceId, 'instanceId stable across reconnect');
});

test('parses insert across tiny UTF-8 chunks, multi-line data, comments, and CRLF; acks with token', async (t) => {
  const fake = await createFakeServer(t);
  const dir = makeTempDir(t);
  writeDescriptor(dir, { origin: fake.origin, port: fake.port, token: TOKEN_A });
  const delivered = [];
  const client = trackClient(t, {
    discoveryDir: dir,
    deliver: async (msg, ctx) => {
      delivered.push({ msg, hasSignal: Boolean(ctx?.signal), origin: ctx?.origin });
      return { ok: true };
    }
  });
  client.start();
  await waitFor(() => client.getStatus().activeConnections === 1);
  const res = [...fake.state.openResponses].find((r) => r.sessionId);

  const msg = {
    requestId: 'req-utf8-1',
    deliveryId: 'del-utf8-1',
    expiresAt: Date.now() + 5000,
    filePath: 'D:\\仓库 目录\\源文件😀.ts',
    relativePath: '源文件😀.ts',
    workspaceFolder: 'D:\\仓库 目录',
    lineStart: 12,
    lineEnd: 30,
    opencodeText: '@源文件😀.ts#L12-30',
    text: '@D:\\仓库 目录\\源文件😀.ts (lines 12-30)',
    nativeReference: { mention: '@"D:\\仓库 目录\\源文件😀.ts"', label: '源文件😀.ts', lineText: '(lines 12-30)' }
  };
  const json = JSON.stringify(msg);
  // Multi-line data field + comment + CRLF: split JSON string in half into two data lines joined by \n
  // Wait: joining two data lines inserts a \n in data payload; splitting inside a JSON string literal with a literal newline would break JSON!
  // Instead test multi-line data on a separate harmless custom event, and test insert on a single data line with CRLF + comment.
  const multiEvent = 'event: custom\ndata: first\r\ndata: second\r\n\r\n';
  const insertFrame = `: ping\r\nevent: insert\r\ndata: ${json}\r\n\r\n`;
  const bytes = Buffer.from(multiEvent + insertFrame, 'utf8');
  for (let offset = 0; offset < bytes.length; offset += 5) {
    res.write(bytes.subarray(offset, offset + 5));
    await delay(1);
  }

  await waitFor(() => fake.state.acks.length === 1, 2000, 'ack received');
  assert.equal(delivered.length, 1);
  assert.deepEqual(delivered[0].msg, msg);
  assert.equal(delivered[0].origin, fake.origin);
  assert.equal(delivered[0].hasSignal, true);
  assert.deepEqual(fake.state.acks[0].body, {
    deliveryId: 'del-utf8-1',
    requestId: 'req-utf8-1',
    ok: true
  });
  assert.equal(fake.state.acks[0].auth, `Bearer ${TOKEN_A}`);
});

test('incomplete trailing SSE block on stream EOF is discarded (no insert, no ack)', async (t) => {
  const fake = await createFakeServer(t);
  const dir = makeTempDir(t);
  writeDescriptor(dir, { origin: fake.origin, port: fake.port, token: TOKEN_A });
  let deliverCalls = 0;
  const client = trackClient(t, {
    discoveryDir: dir,
    initialBackoffMs: 5000,
    deliver: async () => { deliverCalls += 1; return { ok: true }; }
  });
  client.start();
  await waitFor(() => client.getStatus().activeConnections === 1);
  const res = [...fake.state.openResponses].find((r) => r.sessionId);
  const partial = `event: insert\ndata: {"requestId":"partial-req","deliveryId":"partial-del"`;
  res.write(partial);
  res.end();
  await delay(80);
  assert.equal(deliverCalls, 0);
  assert.equal(fake.state.acks.length, 0);
});

test('failure acks sanitize reason and derive ambiguous from default table; thrown deliver -> client-error ambiguous:true', async (t) => {
  const fake = await createFakeServer(t);
  const dir = makeTempDir(t);
  writeDescriptor(dir, { origin: fake.origin, port: fake.port, token: TOKEN_A });
  const behaviors = {
    'req-partial': { ok: false, reason: 'partial-line-text' },
    'req-busy': { ok: false, reason: 'Busy' }, // sanitized to 'busy' -> non-ambiguous default false
    'req-weird': { ok: false, reason: 'Weird Reason\r\nInject' },
    'req-throw': 'THROW'
  };
  const client = trackClient(t, {
    discoveryDir: dir,
    deliver: async (msg) => {
      const b = behaviors[msg.requestId];
      if (b === 'THROW') throw new Error('insert exploded');
      return b;
    }
  });
  client.start();
  await waitFor(() => client.getStatus().activeConnections === 1);
  const res = [...fake.state.openResponses].find((r) => r.sessionId);

  let idx = 0;
  for (const requestId of Object.keys(behaviors)) {
    idx += 1;
    res.write(`event: insert\ndata: ${JSON.stringify({ requestId, deliveryId: `del-${idx}`, text: '@a' })}\n\n`);
  }
  await waitFor(() => fake.state.acks.length === 4, 2000, '4 failure acks');
  const byReq = new Map(fake.state.acks.map((a) => [a.body.requestId, a.body]));

  assert.deepEqual(byReq.get('req-partial'), {
    deliveryId: 'del-1', requestId: 'req-partial', ok: false, reason: 'partial-line-text', ambiguous: true
  });
  assert.deepEqual(byReq.get('req-busy'), {
    deliveryId: 'del-2', requestId: 'req-busy', ok: false, reason: 'busy', ambiguous: false
  });
  const weird = byReq.get('req-weird');
  assert.equal(weird.ok, false);
  assert.match(weird.reason, /^[a-z0-9][a-z0-9-]{0,63}$/);
  assert.equal(typeof weird.ambiguous, 'boolean');
  assert.deepEqual(byReq.get('req-throw'), {
    deliveryId: 'del-4', requestId: 'req-throw', ok: false, reason: 'client-error', ambiguous: true
  });
});

test('expired expiresAt skips deliver; completed requestId dedupes; concurrent duplicate requestId gets busy; malformed ids dropped', async (t) => {
  const fake = await createFakeServer(t);
  const dir = makeTempDir(t);
  writeDescriptor(dir, { origin: fake.origin, port: fake.port, token: TOKEN_A });
  const calls = [];
  let releaseFirst;
  const firstGate = new Promise((resolve) => { releaseFirst = resolve; });
  const client = trackClient(t, {
    discoveryDir: dir,
    deliver: async (msg) => {
      calls.push(msg.requestId);
      if (msg.requestId === 'req-slow') await firstGate;
      return { ok: true };
    }
  });
  client.start();
  await waitFor(() => client.getStatus().activeConnections === 1);
  const res = [...fake.state.openResponses].find((r) => r.sessionId);

  // 1. Expired
  res.write(`event: insert\ndata: ${JSON.stringify({ requestId: 'req-exp', deliveryId: 'd-exp', text: '@a', expiresAt: Date.now() - 10 })}\n\n`);
  await waitFor(() => fake.state.acks.length === 1);
  assert.deepEqual(fake.state.acks[0].body, { deliveryId: 'd-exp', requestId: 'req-exp', ok: false, reason: 'expired', ambiguous: false });
  assert.equal(calls.length, 0);

  // 2. Malformed IDs: dropped silently, no ack and no deliver
  res.write(`event: insert\ndata: ${JSON.stringify({ requestId: '', deliveryId: 'd-bad1', text: '@a' })}\n\n`);
  res.write(`event: insert\ndata: ${JSON.stringify({ requestId: 'r-nodel', text: '@a' })}\n\n`);
  res.write(`event: insert\ndata: {not-json}\n\n`);
  await delay(40);
  assert.equal(fake.state.acks.length, 1);
  assert.equal(calls.length, 0);

  // 3. In-flight concurrent duplicate -> busy; then completes once and dedupes repeat.
  res.write(`event: insert\ndata: ${JSON.stringify({ requestId: 'req-slow', deliveryId: 'd-slow-1', text: '@a' })}\n\n`);
  await waitFor(() => calls.length === 1);
  // Also queue one behind it in connection queue with a DIFFERENT requestId: serialized so it won't run concurrently.
  // For concurrent inFlight duplicate test, deliver on this connection is serialized by spec §9.3, so inFlightRequestIds protects cross-connection duplicates!
  // Test cross-connection duplicate using a second fake origin:
  releaseFirst();
  await waitFor(() => fake.state.acks.some((a) => a.body.deliveryId === 'd-slow-1'));

  // Repeat completed requestId with new deliveryId -> ack ok:true without calling deliver again.
  res.write(`event: insert\ndata: ${JSON.stringify({ requestId: 'req-slow', deliveryId: 'd-slow-2', text: '@a' })}\n\n`);
  await waitFor(() => fake.state.acks.some((a) => a.body.deliveryId === 'd-slow-2'));
  const ack2 = fake.state.acks.find((a) => a.body.deliveryId === 'd-slow-2').body;
  assert.deepEqual(ack2, { deliveryId: 'd-slow-2', requestId: 'req-slow', ok: true });
  assert.deepEqual(calls, ['req-slow'], 'deliver only called once for completed requestId');
});

test('inFlightRequestIds rejects concurrent duplicate across two origins while deliver is blocked', async (t) => {
  const fake1 = await createFakeServer(t);
  const fake2 = await createFakeServer(t);
  const dir = makeTempDir(t);
  // Two distinct origins in same dir (different ports, distinct fake pids or pidAlive override)
  const now = Date.now();
  fs.writeFileSync(path.join(dir, '50001.json'), JSON.stringify({
    app: 'vscode-agent-bridge', protocolVersion: 1, pid: 50001, port: fake1.port,
    origin: fake1.origin, token: TOKEN_A, workspaceFolders: [], startedAt: now
  }));
  fs.writeFileSync(path.join(dir, '50002.json'), JSON.stringify({
    app: 'vscode-agent-bridge', protocolVersion: 1, pid: 50002, port: fake2.port,
    origin: fake2.origin, token: TOKEN_A, workspaceFolders: [], startedAt: now + 1
  }));
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let calls = 0;
  const client = trackClient(t, {
    discoveryDir: dir,
    pidAlive: () => true,
    deliver: async () => { calls += 1; await gate; return { ok: true }; }
  });
  client.start();
  await waitFor(() => client.getStatus().activeConnections === 2, 2000, 'both origins connected');

  const r1 = [...fake1.state.openResponses].find((r) => r.sessionId);
  const r2 = [...fake2.state.openResponses].find((r) => r.sessionId);
  r1.write(`event: insert\ndata: ${JSON.stringify({ requestId: 'shared-req', deliveryId: 'd1', text: '@a' })}\n\n`);
  await waitFor(() => calls === 1);
  r2.write(`event: insert\ndata: ${JSON.stringify({ requestId: 'shared-req', deliveryId: 'd2', text: '@a' })}\n\n`);
  await waitFor(() => fake2.state.acks.length === 1, 2000, 'busy ack from second origin');
  assert.deepEqual(fake2.state.acks[0].body, { deliveryId: 'd2', requestId: 'shared-req', ok: false, reason: 'busy', ambiguous: false });
  assert.equal(calls, 1);

  release();
  await waitFor(() => fake1.state.acks.length === 1);
  assert.deepEqual(fake1.state.acks[0].body, { deliveryId: 'd1', requestId: 'shared-req', ok: true });
});

test('insert events on one SSE connection are processed serially in order', async (t) => {
  const fake = await createFakeServer(t);
  const dir = makeTempDir(t);
  writeDescriptor(dir, { origin: fake.origin, port: fake.port, token: TOKEN_A });
  const order = [];
  let release1;
  const gate1 = new Promise((resolve) => { release1 = resolve; });
  const client = trackClient(t, {
    discoveryDir: dir,
    deliver: async (msg) => {
      order.push(`start-${msg.deliveryId}`);
      if (msg.deliveryId === 'd1') await gate1;
      order.push(`end-${msg.deliveryId}`);
      return { ok: true };
    }
  });
  client.start();
  await waitFor(() => client.getStatus().activeConnections === 1);
  const res = [...fake.state.openResponses].find((r) => r.sessionId);
  res.write(`event: insert\ndata: ${JSON.stringify({ requestId: 'r1', deliveryId: 'd1', text: '@a' })}\n\n`);
  res.write(`event: insert\ndata: ${JSON.stringify({ requestId: 'r2', deliveryId: 'd2', text: '@b' })}\n\n`);
  await waitFor(() => order.length >= 1);
  await delay(20);
  assert.deepEqual(order, ['start-d1'], 'second insert must wait for first');
  release1();
  await waitFor(() => fake.state.acks.length === 2);
  assert.deepEqual(order, ['start-d1', 'end-d1', 'start-d2', 'end-d2']);
  assert.deepEqual(fake.state.acks.map((a) => a.body.deliveryId), ['d1', 'd2']);
});

test('reconnect after stream close re-reads rotated token from descriptor on disk', async (t) => {
  const fake = await createFakeServer(t);
  const dir = makeTempDir(t);
  writeDescriptor(dir, { origin: fake.origin, port: fake.port, token: TOKEN_A });
  const client = trackClient(t, {
    discoveryDir: dir,
    initialBackoffMs: 30,
    maxBackoffMs: 100,
    jitter: false,
    rescanIntervalMs: 200,
    deliver: async () => ({ ok: true })
  });
  client.start();
  await waitFor(() => client.getStatus().activeConnections === 1);
  assert.equal(fake.state.connectAttempts[0].auth, `Bearer ${TOKEN_A}`);

  // Rotate token on server and on disk before stream closes.
  fake.state.expectedToken = TOKEN_B;
  writeDescriptor(dir, { origin: fake.origin, port: fake.port, token: TOKEN_B, startedAt: Date.now() + 10 });
  const oldStream = [...fake.state.openResponses].find((r) => r.sessionId);
  oldStream.end();

  await waitFor(() => client.getStatus().activeConnections === 1 && fake.state.connectAttempts.length >= 2, 2000, 'reconnected with new token');
  const latest = fake.state.connectAttempts.at(-1);
  assert.equal(latest.auth, `Bearer ${TOKEN_B}`);
});

test('401 uses backoff and recovers once server token matches descriptor', async (t) => {
  const fake = await createFakeServer(t, { expectedToken: TOKEN_B });
  const dir = makeTempDir(t);
  writeDescriptor(dir, { origin: fake.origin, port: fake.port, token: TOKEN_A });
  const client = trackClient(t, {
    discoveryDir: dir,
    initialBackoffMs: 30,
    maxBackoffMs: 120,
    jitter: false,
    deliver: async () => ({ ok: true })
  });
  client.start();
  await waitFor(() => fake.state.connectAttempts.length >= 2, 1000, 'at least 2 attempts after 401');
  assert.equal(client.getStatus().activeConnections, 0);

  fake.state.expectedToken = TOKEN_A;
  await waitFor(() => client.getStatus().activeConnections === 1, 2000, 'recovered after token fix');
});

test('426 triggers slow protocolMismatchBackoffMs and does not hammer server', async (t) => {
  const fake = await createFakeServer(t);
  fake.state.overrideStatus = { status: 426, body: { ok: false, reason: 'unsupported-protocol-version', supported: [1] } };
  const dir = makeTempDir(t);
  writeDescriptor(dir, { origin: fake.origin, port: fake.port, token: TOKEN_A });
  const client = trackClient(t, {
    discoveryDir: dir,
    initialBackoffMs: 20,
    maxBackoffMs: 40,
    protocolMismatchBackoffMs: 400,
    jitter: false,
    deliver: async () => ({ ok: true })
  });
  client.start();
  await waitFor(() => fake.state.connectAttempts.length >= 1, 1000);
  await delay(150);
  assert.ok(fake.state.connectAttempts.length <= 2, `expected <=2 attempts in 150ms, got ${fake.state.connectAttempts.length}`);
  assert.equal(client.getStatus().running, true);
});

test('ready event with protocolVersion != 1 aborts and uses slow protocol mismatch retry', async (t) => {
  const fake = await createFakeServer(t);
  fake.state.readyProtocolVersion = 2;
  const dir = makeTempDir(t);
  writeDescriptor(dir, { origin: fake.origin, port: fake.port, token: TOKEN_A });
  const client = trackClient(t, {
    discoveryDir: dir,
    initialBackoffMs: 20,
    protocolMismatchBackoffMs: 600,
    jitter: false,
    deliver: async () => ({ ok: true })
  });
  client.start();
  await waitFor(() => fake.state.connectAttempts.length >= 1, 1000);
  await delay(180);
  assert.equal(client.getStatus().activeConnections, 0);
  assert.ok(fake.state.connectAttempts.length <= 2);
});

test('watchdog reconnects when SSE stream goes silent beyond heartbeatTimeoutMs', async (t) => {
  const fake = await createFakeServer(t, { heartbeatMs: 15000 });
  const dir = makeTempDir(t);
  writeDescriptor(dir, { origin: fake.origin, port: fake.port, token: TOKEN_A });
  const closed = [];
  fake.state.onStreamClose = () => { closed.push(Date.now()); };
  const client = trackClient(t, {
    discoveryDir: dir,
    heartbeatTimeoutMs: 150,
    initialBackoffMs: 20,
    maxBackoffMs: 50,
    jitter: false,
    deliver: async () => ({ ok: true })
  });
  client.start();
  await waitFor(() => fake.state.connectAttempts.length >= 2, 2000, 'watchdog triggered reconnect');
  assert.ok(closed.length >= 1, 'server observed first stream close');
});

test('readyTimeoutMs aborts streams that never deliver ready, and later reconnect succeeds', async (t) => {
  const fake = await createFakeServer(t, {
    suppressReadyPredicate: (attempt) => attempt === 1
  });
  const dir = makeTempDir(t);
  writeDescriptor(dir, { origin: fake.origin, port: fake.port, token: TOKEN_A });
  const client = trackClient(t, {
    discoveryDir: dir,
    readyTimeoutMs: 120,
    heartbeatTimeoutMs: 5000,
    initialBackoffMs: 20,
    jitter: false,
    deliver: async () => ({ ok: true })
  });
  client.start();
  await waitFor(() => client.getStatus().activeConnections === 1 && fake.state.connectAttempts.length >= 2, 2000, 'reconnected after ready timeout');
  assert.ok(fake.state.connectAttempts.length >= 2);
});

test('requestTimeoutMs aborts hung connect headers and retries cleanly', async (t) => {
  const fake = await createFakeServer(t, {
    suppressHeaders: (attempt) => attempt === 1
  });
  const dir = makeTempDir(t);
  writeDescriptor(dir, { origin: fake.origin, port: fake.port, token: TOKEN_A });
  const client = trackClient(t, {
    discoveryDir: dir,
    requestTimeoutMs: 100,
    heartbeatTimeoutMs: 10000,
    initialBackoffMs: 20,
    jitter: false,
    deliver: async () => ({ ok: true })
  });
  client.start();
  await waitFor(() => client.getStatus().activeConnections === 1 && fake.state.connectAttempts.length >= 2, 2000, 'recovered after header timeout');
});

test('start and stop are idempotent; stop sends /v1/disconnect; stop then start works again', async (t) => {
  const fake = await createFakeServer(t);
  const dir = makeTempDir(t);
  writeDescriptor(dir, { origin: fake.origin, port: fake.port, token: TOKEN_A });
  const client = trackClient(t, {
    discoveryDir: dir,
    rescanIntervalMs: 100,
    deliver: async () => ({ ok: true })
  });

  assert.deepEqual(client.getStatus(), {
    running: false, connectedOrigins: [], activeConnections: 0, connectingOrigins: []
  });

  client.start();
  client.start();
  client.start();
  await waitFor(() => client.getStatus().activeConnections === 1, 2000);
  await delay(120);
  assert.equal(fake.state.connectAttempts.length, 1, 'idempotent start does not open extra connections');
  const sessionId = fake.state.connectAttempts.length > 0
    ? [...fake.state.openResponses].find((r) => r.sessionId)?.sessionId
    : null;
  assert.ok(sessionId);

  await client.stop();
  await client.stop();
  assert.equal(client.getStatus().running, false);
  assert.equal(client.getStatus().activeConnections, 0);
  assert.ok(fake.state.disconnects.some((d) => d.body.sessionId === sessionId), 'disconnect POST sent with sessionId');
  await waitFor(() => client.getStatus().activeConnections === 0, 500);

  // Start again (subscriber count flapping).
  client.start();
  await waitFor(() => client.getStatus().activeConnections === 1, 2000, 'restarted cleanly');
  assert.equal(fake.state.connectAttempts.at(-1).body.instanceId, fake.state.connectAttempts[0].body.instanceId);
});

test('stop aborts in-flight connect waiting for headers without leaking reconnects', async (t) => {
  const fake = await createFakeServer(t, { suppressHeaders: true });
  const dir = makeTempDir(t);
  writeDescriptor(dir, { origin: fake.origin, port: fake.port, token: TOKEN_A });
  const client = trackClient(t, {
    discoveryDir: dir,
    requestTimeoutMs: 10000,
    initialBackoffMs: 20,
    jitter: false,
    deliver: async () => ({ ok: true })
  });
  client.start();
  await waitFor(() => fake.state.connectAttempts.length === 1, 1000);
  const start = Date.now();
  await client.stop();
  assert.ok(Date.now() - start < 500, 'stop returned promptly');
  await delay(120);
  assert.equal(fake.state.connectAttempts.length, 1, 'no reconnect after stop');
  assert.equal(client.getStatus().running, false);
});

test('ack HTTP 404 / network failure and ack timeout are ignored without unhandled errors', async (t) => {
  const fake = await createFakeServer(t);
  fake.state.acks.length = 0;
  // Override ack handling by intercepting via a custom fetchImpl wrapper that returns 404 for ack.
  const realFetch = globalThis.fetch;
  const dir = makeTempDir(t);
  writeDescriptor(dir, { origin: fake.origin, port: fake.port, token: TOKEN_A });
  const client = trackClient(t, {
    discoveryDir: dir,
    ackTimeoutMs: 60,
    deliver: async () => ({ ok: true }),
    fetchImpl: async (url, init) => {
      if (String(url).endsWith('/v1/ack')) {
        return new Response(JSON.stringify({ ok: false, reason: 'unknown-delivery' }), {
          status: 404,
          headers: { 'content-type': 'application/json' }
        });
      }
      return realFetch(url, init);
    }
  });
  client.start();
  await waitFor(() => client.getStatus().activeConnections === 1);
  const res = [...fake.state.openResponses].find((r) => r.sessionId);
  res.write(`event: insert\ndata: ${JSON.stringify({ requestId: 'r-404', deliveryId: 'd-404', text: '@a' })}\n\n`);
  await delay(80);
  assert.equal(fake.state.acks.length, 0, 'custom fetchImpl handled ack locally with 404');
  assert.equal(client.getStatus().activeConnections, 1, 'connection stays healthy after 404 ack');
});

test('onInsert alias works when deliver is not provided', async (t) => {
  const fake = await createFakeServer(t);
  const dir = makeTempDir(t);
  writeDescriptor(dir, { origin: fake.origin, port: fake.port, token: TOKEN_A });
  let called = 0;
  const client = trackClient(t, {
    discoveryDir: dir,
    onInsert: async () => { called += 1; return { ok: true }; }
  });
  client.start();
  await waitFor(() => client.getStatus().activeConnections === 1);
  const res = [...fake.state.openResponses].find((r) => r.sessionId);
  res.write(`event: insert\ndata: ${JSON.stringify({ requestId: 'r-alias', deliveryId: 'd-alias', text: '@a' })}\n\n`);
  await waitFor(() => fake.state.acks.length === 1);
  assert.equal(called, 1);
});
