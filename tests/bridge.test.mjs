import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createBridge, ROUTES, PROTOCOL_VERSION, PROTOCOL_SPEC_URL } from '../bridge.js';
import { PROTOCOL_VERSION as UP_VERSION, PROTOCOL_SPEC_URL as UP_URL } from '../upstream.js';
import { createSessionRootResolver } from '../session-root.js';

function startServer(bridge) {
  return new Promise((resolve) => {
    const server = http.createServer(async (req, res) => {
      const pathname = new URL(req.url, 'http://127.0.0.1').pathname;
      if (pathname === ROUTES.events) bridge.handleEventsRequest(req, res);
      else if (pathname === ROUTES.ack) await bridge.handleAckRequest(req, res);
      else if (pathname === ROUTES.presence) await bridge.handlePresenceRequest(req, res);
      else {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, reason: 'not-found' }));
      }
    });
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

async function closeServer(server) {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(() => resolve()));
}

function connectSubscriber(port, sessionId, root, onInsert) {
  return new Promise((resolve, reject) => {
    let resolveHello;
    const hello = new Promise((ready) => { resolveHello = ready; });
    let responseRef;
    const request = http.get({
      host: '127.0.0.1',
      port,
      path: `${ROUTES.events}?sessionId=${encodeURIComponent(sessionId)}&root=${encodeURIComponent(root)}`,
      headers: { accept: 'text/event-stream' }
    }, (response) => {
      responseRef = response;
      let buffer = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => {
        buffer += chunk;
        let boundary = buffer.indexOf('\n\n');
        while (boundary >= 0) {
          const frame = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          let event = 'message';
          const data = [];
          for (const rawLine of frame.split('\n')) {
            const line = rawLine.replace(/\r$/, '');
            if (line.startsWith('event:')) event = line.slice(6).replace(/^ /, '');
            else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
          }
          if (data.length > 0) {
            const parsed = JSON.parse(data.join('\n'));
            if (event === 'insert' && onInsert) {
              void Promise.resolve(onInsert(parsed)).catch(() => {});
            } else if (event === 'hello') {
              resolveHello(parsed);
            }
          }
          boundary = buffer.indexOf('\n\n');
        }
      });
      resolve({
        request,
        response,
        hello,
        close() {
          try { request.destroy(); } catch { /* ignore */ }
          try { responseRef?.destroy(); } catch { /* ignore */ }
        }
      });
    });
    request.on('error', (error) => {
      // Socket errors after settlement are expected when closing test clients.
      if (responseRef) return;
      reject(error);
    });
  });
}

function jsonRequest(port, pathname, options = {}) {
  return new Promise((resolve, reject) => {
    const request = http.request({
      host: '127.0.0.1',
      port,
      path: pathname,
      method: options.method ?? 'GET',
      headers: options.headers ?? {}
    }, (response) => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => { body += chunk; });
      response.on('end', () => {
        let json;
        try { json = JSON.parse(body); } catch { json = undefined; }
        resolve({ status: response.statusCode, body: json, headers: response.headers });
      });
    });
    request.on('error', reject);
    if (options.body !== undefined) request.write(options.body);
    request.end();
  });
}

async function waitFor(predicate, timeoutMs = 1500) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 4));
  }
  throw new Error('condition did not become true');
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function ack(port, message, ok, reason) {
  return jsonRequest(port, ROUTES.ack, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      deliveryId: message.deliveryId,
      requestId: message.requestId,
      ok,
      ...(reason !== undefined ? { reason } : {})
    })
  });
}

function reportPresence(port, subscriberId) {
  return jsonRequest(port, ROUTES.presence, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ subscriberId })
  });
}

test('exports protocol constants and internal route table, without legacy HTTP routes', () => {
  assert.deepEqual(ROUTES, {
    events: '/dsh-vscode-connector/events',
    ack: '/dsh-vscode-connector/ack',
    presence: '/dsh-vscode-connector/presence'
  });
  assert.equal(PROTOCOL_VERSION, 1);
  assert.equal(PROTOCOL_VERSION, UP_VERSION);
  assert.equal(PROTOCOL_SPEC_URL, UP_URL);
  const bridge = createBridge({ token: 'ignored-token-is-not-required' });
  assert.equal(typeof bridge.notify, 'function');
  assert.equal(typeof bridge.subscriberCount, 'function');
  assert.equal(typeof bridge.onDidChangeSubscribers, 'function');
  assert.equal(typeof bridge.acceptAck, 'function');
  assert.equal(typeof bridge.acceptPresence, 'function');
  assert.equal(bridge.handleHealthRequest, undefined);
  assert.equal(bridge.handleNotifyRequest, undefined);
  assert.deepEqual(bridge.health(), { ok: true, clients: 0, sessions: 0 });
  bridge.dispose();
});

test('notify validates payload, absolute filePath, nativeReference and expiry', async () => {
  const bridge = createBridge({ ackTimeoutMs: 50, totalTimeoutMs: 100 });
  const base = { requestId: 'r-valid', filePath: path.resolve('/tmp/a.ts'), text: '@a.ts' };
  const invalidCases = [
    null,
    {},
    { ...base, requestId: '' },
    { ...base, requestId: 'x'.repeat(201) },
    { ...base, filePath: '' },
    { ...base, filePath: 'relative/path/a.ts' },
    { ...base, filePath: 'x'.repeat(4097) },
    { ...base, text: '' },
    { ...base, text: '   \n ' },
    { ...base, text: 'a'.repeat(32 * 1024 + 1) },
    { ...base, nativeReference: { mention: 'a.ts', label: 'a.ts', lineText: '' } },
    { ...base, nativeReference: { mention: '@a.ts', label: 'a\r\nb', lineText: '' } },
    { ...base, nativeReference: { mention: '@a\r\nb', label: 'a.ts', lineText: '' } },
    { ...base, nativeReference: { mention: '@a.ts', label: 'a.ts', lineText: 'x'.repeat(201) } }
  ];
  for (const payload of invalidCases) {
    assert.deepEqual(await bridge.notify(payload), { ok: false, reason: 'invalid', ambiguous: false });
  }
  assert.deepEqual(
    await bridge.notify({ ...base, expiresAt: Date.now() - 5 }),
    { ok: false, reason: 'expired', ambiguous: false }
  );
  assert.deepEqual(
    await bridge.notify(base),
    { ok: false, reason: 'no-subscriber', ambiguous: false }
  );
  bridge.dispose();
});

test('expired expiresAt never sends SSE to connected subscribers', async (t) => {
  const bridge = createBridge({ ackTimeoutMs: 100, totalTimeoutMs: 200 });
  const server = await startServer(bridge);
  t.after(async () => { bridge.dispose(); await closeServer(server); });
  let received = 0;
  const sub = await connectSubscriber(server.address().port, 's-exp', 'D:/repo', () => { received += 1; });
  t.after(() => sub.close());
  await sub.hello;
  await waitFor(() => bridge.subscriberCount() === 1);
  const result = await bridge.notify({
    requestId: 'r-exp-sse',
    filePath: 'D:/repo/a.ts',
    text: '@a.ts',
    expiresAt: Date.now() - 1
  });
  assert.deepEqual(result, { ok: false, reason: 'expired', ambiguous: false });
  await delay(20);
  assert.equal(received, 0);
});

test('native chip labels follow subscriber cwd, home, or absolute path with boundary safety', async (t) => {
  const bridge = createBridge({ ackTimeoutMs: 200, totalTimeoutMs: 500 });
  const server = await startServer(bridge);
  t.after(async () => { bridge.dispose(); await closeServer(server); });
  const home = os.homedir();
  const cwd = path.join(home, 'dsh-vsc-test-cwd');
  const inside = path.join(cwd, 'src', 'app.ts');
  const inHome = path.join(home, 'dsh-vsc-home-dir', 'other.ts');
  const siblingCwd = path.join(`${cwd}-other`, 'app.ts');
  const siblingHome = path.join(`${home}-other`, 'other.ts');
  const outsideHome = path.join(path.parse(home).root, 'dsh-vsc-outside-home', 'other.ts');
  const received = [];
  const sub = await connectSubscriber(server.address().port, 'session-labels', cwd, async (message) => {
    received.push(message);
    await ack(server.address().port, message, true);
  });
  t.after(() => sub.close());
  await sub.hello;
  await waitFor(() => bridge.subscriberCount() === 1);

  const cases = [
    { filePath: inside, label: 'src/app.ts' },
    { filePath: inHome, label: '~/dsh-vsc-home-dir/other.ts' },
    { filePath: siblingCwd, label: '~/dsh-vsc-test-cwd-other/app.ts' },
    { filePath: siblingHome, label: path.normalize(siblingHome) },
    { filePath: outsideHome, label: path.normalize(outsideHome) }
  ];
  for (const [index, item] of cases.entries()) {
    const result = await bridge.notify({
      requestId: `label-${index}`,
      filePath: item.filePath,
      text: `@${item.filePath} (line 1)`,
      nativeReference: { mention: `@${item.filePath}`, label: 'fallback.ts', lineText: '(line 1)' }
    });
    assert.deepEqual(result, { ok: true });
  }
  await waitFor(() => received.length === cases.length);
  for (const [index, item] of cases.entries()) {
    assert.equal(received[index].nativeReference.label, item.label);
    assert.equal(received[index].nativeReference.mention, `@${item.filePath}`);
    assert.equal(received[index].nativeReference.lineText, '(line 1)');
  }
});

test('labels follow each receiving subscriber root on focus switch and SSE carries expiresAt', async (t) => {
  const bridge = createBridge({ ackTimeoutMs: 200, totalTimeoutMs: 500 });
  const server = await startServer(bridge);
  t.after(async () => { bridge.dispose(); await closeServer(server); });
  const port = server.address().port;
  const home = os.homedir();
  const firstRoot = path.join(home, 'dsh-first-root');
  const secondRoot = path.join(home, 'dsh-second-root');
  const sharedFile = path.join(secondRoot, 'src', 'note.md');
  const firstMessages = [];
  const secondMessages = [];
  const first = await connectSubscriber(port, 's-first', firstRoot, async (m) => {
    firstMessages.push(m);
    await ack(port, m, true);
  });
  const second = await connectSubscriber(port, 's-second', secondRoot, async (m) => {
    secondMessages.push(m);
    await ack(port, m, true);
  });
  t.after(() => { first.close(); second.close(); });
  const firstHello = await first.hello;
  const secondHello = await second.hello;
  await waitFor(() => bridge.subscriberCount() === 2);

  assert.equal((await reportPresence(port, secondHello.subscriberId)).status, 200);
  const expiresAt = Date.now() + 2000;
  const r1 = await bridge.notify({
    requestId: 'r-label-b',
    filePath: sharedFile,
    text: `@${sharedFile}`,
    nativeReference: { mention: `@${sharedFile}`, label: 'note.md', lineText: '(line 3)' },
    expiresAt
  });
  assert.deepEqual(r1, { ok: true });
  assert.equal(secondMessages.length, 1);
  assert.equal(firstMessages.length, 0);
  assert.equal(secondMessages[0].expiresAt, expiresAt);
  assert.equal(secondMessages[0].nativeReference.label, 'src/note.md');

  await delay(5);
  assert.equal((await reportPresence(port, firstHello.subscriberId)).status, 200);
  const r2 = await bridge.notify({
    requestId: 'r-label-a',
    filePath: sharedFile,
    text: `@${sharedFile}`,
    nativeReference: { mention: `@${sharedFile}`, label: 'note.md', lineText: '(line 3)' }
  });
  assert.deepEqual(r2, { ok: true });
  assert.equal(firstMessages.length, 1);
  assert.equal(firstMessages[0].expiresAt, undefined);
  assert.equal(firstMessages[0].nativeReference.label, '~/dsh-second-root/src/note.md');
  assert.equal(firstMessages[0].nativeReference.mention, `@${sharedFile}`);
  assert.equal(firstMessages[0].nativeReference.lineText, '(line 3)');
  assert.equal(secondMessages.length, 1);
});

test('subscriber query validation, presence validation, and candidate focus ordering', async (t) => {
  const bridge = createBridge({ ackTimeoutMs: 200, totalTimeoutMs: 500 });
  const server = await startServer(bridge);
  t.after(async () => { bridge.dispose(); await closeServer(server); });
  const port = server.address().port;

  const badSession = await jsonRequest(port, `${ROUTES.events}?sessionId=&root=${encodeURIComponent('D:/a')}`);
  assert.equal(badSession.status, 400);
  assert.equal(badSession.body.reason, 'invalid-subscriber');
  const badRoot = await jsonRequest(port, `${ROUTES.events}?sessionId=s1&root=${encodeURIComponent('not-absolute')}`);
  assert.equal(badRoot.status, 400);
  assert.equal(badRoot.body.reason, 'invalid-subscriber');

  const invalidPresence = await reportPresence(port, '');
  assert.equal(invalidPresence.status, 400);
  assert.deepEqual(invalidPresence.body, { ok: false, reason: 'invalid-presence' });
  const unknownPresence = await reportPresence(port, 'unknown');
  assert.equal(unknownPresence.status, 404);
  assert.deepEqual(unknownPresence.body, { ok: false, reason: 'unknown-subscriber' });

  const seen = [];
  const first = await connectSubscriber(port, 's-first', 'D:/first', async (m) => {
    seen.push('first');
    await ack(port, m, true);
  });
  const second = await connectSubscriber(port, 's-second', 'D:/second', async (m) => {
    seen.push('second');
    await ack(port, m, true);
  });
  t.after(() => { first.close(); second.close(); });
  const firstHello = await first.hello;
  const secondHello = await second.hello;
  await waitFor(() => bridge.subscriberCount() === 2);

  // With no presence reports, higher connection sequence wins.
  assert.deepEqual(await bridge.notify({ requestId: 'r-seq', filePath: 'D:/x/a.ts', text: '@a' }), { ok: true });
  assert.deepEqual(seen, ['second']);

  // Focusing first moves it ahead of second despite lower sequence.
  assert.equal((await reportPresence(port, firstHello.subscriberId)).status, 200);
  await delay(5);
  assert.equal((await reportPresence(port, firstHello.subscriberId)).status, 200);
  assert.deepEqual(await bridge.notify({ requestId: 'r-focus-1', filePath: 'D:/x/a.ts', text: '@a' }), { ok: true });
  assert.deepEqual(seen, ['second', 'first']);

  await delay(5);
  assert.equal((await reportPresence(port, secondHello.subscriberId)).status, 200);
  assert.deepEqual(await bridge.notify({ requestId: 'r-focus-2', filePath: 'D:/x/a.ts', text: '@a' }), { ok: true });
  assert.deepEqual(seen, ['second', 'first', 'second']);
});

test('internal ack validation: bad ack does not settle pending, unknown delivery 404, valid ack 200', async (t) => {
  const bridge = createBridge({ ackTimeoutMs: 500, totalTimeoutMs: 800 });
  const server = await startServer(bridge);
  t.after(async () => { bridge.dispose(); await closeServer(server); });
  const port = server.address().port;
  let message;
  const sub = await connectSubscriber(port, 's-ack', 'D:/repo', (m) => { message = m; });
  t.after(() => sub.close());
  await sub.hello;
  await waitFor(() => bridge.subscriberCount() === 1);

  const pendingPromise = bridge.notify({ requestId: 'r-ack-1', filePath: 'D:/repo/a.ts', text: '@a' });
  await waitFor(() => message !== undefined);

  const badAck = await jsonRequest(port, ROUTES.ack, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ deliveryId: message.deliveryId, requestId: message.requestId, ok: 'yes' })
  });
  assert.equal(badAck.status, 400);
  assert.equal(badAck.body.reason, 'invalid-ack');

  const badReasonAck = await jsonRequest(port, ROUTES.ack, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ deliveryId: message.deliveryId, requestId: message.requestId, ok: false, reason: 'bad reason\r\n' })
  });
  assert.equal(badReasonAck.status, 400);
  assert.equal(badReasonAck.body.reason, 'invalid-ack');

  const wrongReq = await ack(port, { ...message, requestId: 'other-req' }, true);
  assert.equal(wrongReq.status, 404);
  assert.equal(wrongReq.body.reason, 'unknown-delivery');

  const unknownDel = await ack(port, { ...message, deliveryId: 'unknown-delivery-id' }, true);
  assert.equal(unknownDel.status, 404);
  assert.equal(unknownDel.body.reason, 'unknown-delivery');

  // Pending delivery is still alive after invalid acks; valid ack resolves it.
  const goodAck = await ack(port, message, true);
  assert.equal(goodAck.status, 200);
  assert.deepEqual(goodAck.body, { ok: true });
  assert.deepEqual(await pendingPromise, { ok: true });
  // Late duplicate ack is unknown now.
  assert.equal((await ack(port, message, true)).status, 404);

  const getOnAck = await jsonRequest(port, ROUTES.ack);
  assert.equal(getOnAck.status, 405);
  assert.equal(getOnAck.headers.allow, 'POST');
  const postOnEvents = await jsonRequest(port, ROUTES.events, { method: 'POST' });
  assert.equal(postOnEvents.status, 405);
  assert.equal(postOnEvents.headers.allow, 'GET');
});

test('busy nack falls back to next subscriber in order, single subscriber busy is non-ambiguous', async (t) => {
  const bridge = createBridge({ ackTimeoutMs: 300, totalTimeoutMs: 600 });
  const server = await startServer(bridge);
  t.after(async () => { bridge.dispose(); await closeServer(server); });
  const port = server.address().port;
  const seen = [];
  let okSubscriber = 'A';
  const subA = await connectSubscriber(port, 's-a', 'D:/repo', async (m) => {
    seen.push('A');
    await ack(port, m, okSubscriber === 'A', okSubscriber === 'A' ? undefined : 'busy');
  });
  const subB = await connectSubscriber(port, 's-b', 'D:/repo', async (m) => {
    seen.push('B');
    await ack(port, m, okSubscriber === 'B', okSubscriber === 'B' ? undefined : 'busy');
  });
  t.after(() => { subA.close(); subB.close(); });
  const ah = await subA.hello;
  const bh = await subB.hello;
  await waitFor(() => bridge.subscriberCount() === 2);

  // Focus B so B is first candidate and A second.
  await reportPresence(port, bh.subscriberId);
  okSubscriber = 'A';
  assert.deepEqual(await bridge.notify({ requestId: 'r-fb', filePath: 'D:/repo/a.ts', text: '@a' }), { ok: true });
  assert.deepEqual(seen, ['B', 'A']);

  // Both nack busy with plenty of remaining budget -> lastReason busy, ambiguous:false.
  seen.length = 0;
  okSubscriber = 'none';
  assert.deepEqual(
    await bridge.notify({ requestId: 'r-all-busy', filePath: 'D:/repo/a.ts', text: '@a' }),
    { ok: false, reason: 'busy', ambiguous: false }
  );
  assert.equal(seen.length, 2);

  // Disconnect A so only B remains -> single-subscriber busy.
  subA.close();
  await waitFor(() => bridge.subscriberCount() === 1);
  seen.length = 0;
  assert.deepEqual(
    await bridge.notify({ requestId: 'r-one-busy', filePath: 'D:/repo/a.ts', text: '@a' }),
    { ok: false, reason: 'busy', ambiguous: false }
  );
  assert.deepEqual(seen, ['B']);
  assert.ok(ah);
});

test('timeout and partial-line-text and client-error are ambiguous:true and never retry next subscriber', async (t) => {
  const bridge = createBridge({ ackTimeoutMs: 50, totalTimeoutMs: 400 });
  const server = await startServer(bridge);
  t.after(async () => { bridge.dispose(); await closeServer(server); });
  const port = server.address().port;
  let secondSeen = 0;
  let mode = 'silent';
  const first = await connectSubscriber(port, 's-first', 'D:/repo', async (m) => {
    if (mode === 'silent') return; // never ack
    if (mode === 'partial') await ack(port, m, false, 'partial-line-text');
    else if (mode === 'unknown-err') await ack(port, m, false, 'client-error');
  });
  const second = await connectSubscriber(port, 's-second', 'D:/repo', async (m) => {
    secondSeen += 1;
    await ack(port, m, true);
  });
  t.after(() => { first.close(); second.close(); });
  await first.hello;
  const secondHello = await second.hello;
  await waitFor(() => bridge.subscriberCount() === 2);

  // Make first subscriber preferred via presence, then second older? Presence first wins:
  // Connect a fresh higher-priority subscriber? Easier: focus first last and give second presence 0.
  // Ensure first is candidate #1: report presence on first AFTER a delay so lastFocusedAt > 0 and newer than second's.
  await reportPresence(port, secondHello.subscriberId);
  await delay(5);
  const fh = await first.hello;
  await reportPresence(port, fh.subscriberId);

  const timedOut = await bridge.notify({ requestId: 'r-timeout', filePath: 'D:/repo/a.ts', text: '@a' });
  assert.deepEqual(timedOut, { ok: false, reason: 'timeout', ambiguous: true });
  assert.equal(secondSeen, 0);

  mode = 'partial';
  const partial = await bridge.notify({ requestId: 'r-partial', filePath: 'D:/repo/a.ts', text: '@a' });
  assert.deepEqual(partial, { ok: false, reason: 'partial-line-text', ambiguous: true });
  assert.equal(secondSeen, 0);

  mode = 'unknown-err';
  const clientErr = await bridge.notify({ requestId: 'r-client-err', filePath: 'D:/repo/a.ts', text: '@a' });
  assert.deepEqual(clientErr, { ok: false, reason: 'client-error', ambiguous: true });
  assert.equal(secondSeen, 0);
});

test('inFlightRequests deduplicates concurrent requestId and releases after settlement', async (t) => {
  const bridge = createBridge({ ackTimeoutMs: 500, totalTimeoutMs: 800 });
  const server = await startServer(bridge);
  t.after(async () => { bridge.dispose(); await closeServer(server); });
  const port = server.address().port;
  const received = [];
  const sub = await connectSubscriber(port, 's-dedupe', 'D:/repo', (m) => { received.push(m); });
  t.after(() => sub.close());
  await sub.hello;
  await waitFor(() => bridge.subscriberCount() === 1);

  const firstPromise = bridge.notify({ requestId: 'dup-req', filePath: 'D:/repo/a.ts', text: '@a' });
  await waitFor(() => received.length === 1);

  const concurrent = await bridge.notify({ requestId: 'dup-req', filePath: 'D:/repo/a.ts', text: '@a' });
  assert.deepEqual(concurrent, { ok: false, reason: 'busy', ambiguous: false });
  assert.equal(received.length, 1);

  await ack(port, received[0], true);
  assert.deepEqual(await firstPromise, { ok: true });

  const secondRound = bridge.notify({ requestId: 'dup-req', filePath: 'D:/repo/a.ts', text: '@a' });
  await waitFor(() => received.length === 2);
  await ack(port, received[1], true);
  assert.deepEqual(await secondRound, { ok: true });
});

test('external AbortSignal aborts mid-delivery promptly with connection-lost ambiguous:true and cleans pending', async (t) => {
  const bridge = createBridge({ ackTimeoutMs: 5000, totalTimeoutMs: 8000 });
  const server = await startServer(bridge);
  t.after(async () => { bridge.dispose(); await closeServer(server); });
  const port = server.address().port;
  let message;
  const sub = await connectSubscriber(port, 's-abort', 'D:/repo', (m) => { message = m; });
  t.after(() => sub.close());
  await sub.hello;
  await waitFor(() => bridge.subscriberCount() === 1);

  const controller = new AbortController();
  const pendingPromise = bridge.notify(
    { requestId: 'r-abort', filePath: 'D:/repo/a.ts', text: '@a' },
    { signal: controller.signal, totalTimeoutMs: 8000 }
  );
  await waitFor(() => message !== undefined);
  const started = Date.now();
  controller.abort();
  assert.deepEqual(await pendingPromise, { ok: false, reason: 'connection-lost', ambiguous: true });
  assert.ok(Date.now() - started < 300, 'abort should settle promptly');

  const lateAck = await ack(port, message, true);
  assert.equal(lateAck.status, 404);
  assert.equal(lateAck.body.reason, 'unknown-delivery');

  // Pre-aborted signal never sends SSE and settles non-ambiguously.
  const pre = new AbortController();
  pre.abort();
  const countBefore = message ? 1 : 0;
  assert.deepEqual(
    await bridge.notify({ requestId: 'r-pre-abort', filePath: 'D:/repo/a.ts', text: '@a' }, { signal: pre.signal }),
    { ok: false, reason: 'unavailable', ambiguous: false }
  );
  assert.equal(countBefore, 1);
});

test('totalTimeoutMs and legacy timeoutMs budget options bound waiting on silent subscriber', async (t) => {
  const bridge = createBridge({ ackTimeoutMs: 2000, totalTimeoutMs: 3000 });
  const server = await startServer(bridge);
  t.after(async () => { bridge.dispose(); await closeServer(server); });
  const sub = await connectSubscriber(server.address().port, 's-budget', 'D:/repo', () => {});
  t.after(() => sub.close());
  await sub.hello;
  await waitFor(() => bridge.subscriberCount() === 1);

  const start1 = Date.now();
  const r1 = await bridge.notify(
    { requestId: 'r-budget-1', filePath: 'D:/repo/a.ts', text: '@a' },
    { totalTimeoutMs: 60 }
  );
  assert.deepEqual(r1, { ok: false, reason: 'timeout', ambiguous: true });
  assert.ok(Date.now() - start1 < 300);

  const start2 = Date.now();
  const r2 = await bridge.notify(
    { requestId: 'r-budget-2', filePath: 'D:/repo/a.ts', text: '@a' },
    { timeoutMs: 60 }
  );
  assert.deepEqual(r2, { ok: false, reason: 'timeout', ambiguous: true });
  assert.ok(Date.now() - start2 < 300);
});

test('onDidChangeSubscribers fires on add/remove, supports unsubscribe, and survives throwing listeners', async (t) => {
  const bridge = createBridge({ heartbeatMs: 1000 });
  const server = await startServer(bridge);
  t.after(async () => { bridge.dispose(); await closeServer(server); });
  const events = [];
  const unsub = bridge.onDidChangeSubscribers((count) => {
    events.push(['good', count, bridge.subscriberCount()]);
  });
  bridge.onDidChangeSubscribers(() => {
    throw new Error('listener boom');
  });

  const sub = await connectSubscriber(server.address().port, 's-listen', 'D:/repo', () => {});
  await sub.hello;
  await waitFor(() => events.some((e) => e[1] === 1));
  assert.equal(bridge.subscriberCount(), 1);

  sub.close();
  await waitFor(() => bridge.subscriberCount() === 0);
  assert.ok(events.some((e) => e[0] === 'good' && e[1] === 0));

  const before = events.length;
  unsub();
  const sub2 = await connectSubscriber(server.address().port, 's-listen-2', 'D:/repo', () => {});
  await sub2.hello;
  await waitFor(() => bridge.subscriberCount() === 1);
  assert.equal(events.length, before, 'unsubscribed listener should not be called');
  sub2.close();
  await waitFor(() => bridge.subscriberCount() === 0);
  bridge.dispose();
});

test('dispose settles in-flight notify with disposed/ambiguous:true, closes SSE, and is idempotent', async (t) => {
  const bridge = createBridge({ ackTimeoutMs: 5000, totalTimeoutMs: 8000, heartbeatMs: 5000 });
  const server = await startServer(bridge);
  t.after(async () => { await closeServer(server); });
  const sub = await connectSubscriber(server.address().port, 's-close', 'D:/repo', () => {});
  let streamEnded = false;
  sub.response.on('end', () => { streamEnded = true; });
  sub.response.on('close', () => { streamEnded = true; });
  await sub.hello;
  await waitFor(() => bridge.subscriberCount() === 1);

  const pendingPromise = bridge.notify({ requestId: 'r-close', filePath: 'D:/repo/a.ts', text: '@a' });
  await delay(20);
  bridge.dispose();
  assert.deepEqual(await pendingPromise, { ok: false, reason: 'disposed', ambiguous: true });
  await waitFor(() => bridge.subscriberCount() === 0);
  assert.equal(bridge.health().clients, 0);
  assert.equal(bridge.health().sessions, 0);
  assert.equal(bridge.health().ok, false);
  await waitFor(() => streamEnded || sub.response.destroyed);
  bridge.dispose(); // idempotent
  sub.close();

  assert.deepEqual(
    await bridge.notify({ requestId: 'r-after', filePath: 'D:/repo/a.ts', text: '@a' }),
    { ok: false, reason: 'disposed', ambiguous: true }
  );
});

test('subscriber disconnect mid-delivery settles ambiguous connection-lost without trying next', async (t) => {
  const bridge = createBridge({ ackTimeoutMs: 1000, totalTimeoutMs: 1500 });
  const server = await startServer(bridge);
  t.after(async () => { bridge.dispose(); await closeServer(server); });
  const port = server.address().port;
  let firstMsg;
  const first = await connectSubscriber(port, 's-drop-1', 'D:/repo', (m) => {
    firstMsg = m;
    first.close(); // drop connection right after receiving insert, before ack
  });
  const secondSeen = [];
  const second = await connectSubscriber(port, 's-drop-2', 'D:/repo', async (m) => {
    secondSeen.push(m);
    await ack(port, m, true);
  });
  t.after(() => { first.close(); second.close(); });
  await first.hello;
  await second.hello;
  await waitFor(() => bridge.subscriberCount() === 2);
  // Give second an older lastFocusedAt and first the newest presence so first is preferred:
  // second connected after first, so focus first explicitly after second connected.
  // (firstHello is still available via first.hello)
  const fh = await first.hello;
  await reportPresence(port, fh.subscriberId);

  const result = await bridge.notify({ requestId: 'r-mid-drop', filePath: 'D:/repo/a.ts', text: '@a' });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'connection-lost');
  assert.equal(result.ambiguous, true);
  assert.ok(firstMsg);
  assert.equal(secondSeen.length, 0);
});

test('chip label uses session effective workingDirectory (worktree) instead of immutable subscriber root', async (t) => {
  const mainRoot = path.join(os.tmpdir(), 'dsh-vsc-wt-main-label');
  const wtRoot = path.join(mainRoot, '.agents', 'worktrees', 'feat-label');
  const insideWt = path.join(wtRoot, 'src', 'app.ts');
  const homeOther = path.join(os.homedir(), 'dsh-vsc-wt-home-other.ts');

  // Subscriber root is the OLD main repo cwd (simulating summary.cwd/header.cwd).
  const bridge = createBridge({
    ackTimeoutMs: 300,
    totalTimeoutMs: 1000,
    resolveSessionRoot: (sessionId) => (sessionId === 's-worktree' ? wtRoot : undefined)
  });
  const server = await startServer(bridge);
  t.after(async () => { bridge.dispose(); await closeServer(server); });
  const port = server.address().port;
  const received = [];
  const sub = await connectSubscriber(port, 's-worktree', mainRoot, async (m) => {
    received.push(m);
    await ack(port, m, true);
  });
  t.after(() => sub.close());
  await sub.hello;
  await waitFor(() => bridge.subscriberCount() === 1);

  const mention = '@' + insideWt;
  const r1 = await bridge.notify({
    requestId: 'wt-label-1',
    filePath: insideWt,
    text: `${mention} (line 12)`,
    nativeReference: { mention, label: 'app.ts', lineText: '(line 12)' }
  });
  assert.deepEqual(r1, { ok: true });
  assert.equal(received.length, 1);
  assert.equal(received[0].nativeReference.label, 'src/app.ts');
  assert.equal(received[0].nativeReference.mention, mention, 'mention/ref stays full absolute path');
  assert.equal(received[0].nativeReference.lineText, '(line 12)');
  assert.equal(received[0].text, `${mention} (line 12)`);

  // File outside worktree but inside home -> falls back to ~/ relative to home, not main repo.
  const r2 = await bridge.notify({
    requestId: 'wt-label-2',
    filePath: homeOther,
    text: '@' + homeOther,
    nativeReference: { mention: '@' + homeOther, label: 'fallback.ts', lineText: '' }
  });
  assert.equal(r2.ok, true);
  assert.equal(received[1].nativeReference.label, '~/dsh-vsc-wt-home-other.ts');
});

test('per-session effective root resolution is cached per notify call only and separated per session', async (t) => {
  const base = path.join(os.tmpdir(), 'dsh-vsc-wt-cache');
  const wtA = path.join(base, 'wt-a');
  const wtB = path.join(base, 'wt-b');
  const subRootFallback = path.join(base, 'fallback-root');
  let currentDir = wtA;
  let resolverCalls = 0;

  const bridge = createBridge({
    ackTimeoutMs: 400,
    totalTimeoutMs: 2000,
    resolveSessionRoot: () => {
      resolverCalls += 1;
      return currentDir;
    }
  });
  const server = await startServer(bridge);
  t.after(async () => { bridge.dispose(); await closeServer(server); });
  const port = server.address().port;

  const labels1 = [];
  const labels2 = [];
  const sub1 = await connectSubscriber(port, 's-shared', subRootFallback, async (m) => {
    labels1.push(m.nativeReference.label);
    await ack(port, m, false, 'busy'); // non-ambiguous -> bridge tries next candidate
  });
  const sub2 = await connectSubscriber(port, 's-shared', path.join(base, 'other-tab-root'), async (m) => {
    labels2.push(m.nativeReference.label);
    await ack(port, m, true);
  });
  t.after(() => { sub1.close(); sub2.close(); });
  const hello1 = await sub1.hello;
  await sub2.hello;
  await waitFor(() => bridge.subscriberCount() === 2);
  // Ensure sub1 has strictly newer lastFocusedAt so it is tried first.
  await delay(10);
  await reportPresence(port, hello1.subscriberId);

  const fileA = path.join(wtA, 'src', 'a.ts');
  const r1 = await bridge.notify({
    requestId: 'cache-round-1',
    filePath: fileA,
    text: '@' + fileA,
    nativeReference: { mention: '@' + fileA, label: 'a.ts', lineText: '' }
  });
  assert.deepEqual(r1, { ok: true });
  assert.deepEqual(labels1, ['src/a.ts']);
  assert.deepEqual(labels2, ['src/a.ts'], 'two tabs of same session both label relative to session worktree');
  assert.equal(resolverCalls, 1, 'resolver called once per sessionId within one notify despite 2 candidates');

  // Switch session working directory -> next notify re-resolves immediately (no cross-notify cache).
  currentDir = wtB;
  const fileB = path.join(wtB, 'src', 'b.ts');
  const r2 = await bridge.notify({
    requestId: 'cache-round-2',
    filePath: fileB,
    text: '@' + fileB,
    nativeReference: { mention: '@' + fileB, label: 'b.ts', lineText: '' }
  });
  assert.equal(r2.ok, true);
  assert.deepEqual(labels1, ['src/a.ts', 'src/b.ts'], 'busy candidate retried and got fresh label for wtB');
  assert.deepEqual(labels2, ['src/a.ts', 'src/b.ts']);
  assert.equal(resolverCalls, 2);
});

test('bridge label resolver falls back cleanly on undefined/empty/throw and keeps non-worktree labels', async (t) => {
  const mainRoot = path.join(os.tmpdir(), 'dsh-vsc-wt-fallback');
  const insideMain = path.join(mainRoot, 'lib', 'x.ts');
  const modes = ['undefined', 'empty', 'throw', 'nonstring'];
  let mode = 'undefined';

  const bridge = createBridge({
    ackTimeoutMs: 300,
    totalTimeoutMs: 1000,
    resolveSessionRoot: () => {
      if (mode === 'throw') throw new Error('boom');
      if (mode === 'empty') return '';
      if (mode === 'nonstring') return 123;
      return undefined;
    }
  });
  const server = await startServer(bridge);
  t.after(async () => { bridge.dispose(); await closeServer(server); });
  const port = server.address().port;
  const labels = [];
  const sub = await connectSubscriber(port, 's-fb', mainRoot, async (m) => {
    labels.push(m.nativeReference.label);
    await ack(port, m, true);
  });
  t.after(() => sub.close());
  await sub.hello;
  await waitFor(() => bridge.subscriberCount() === 1);

  for (const [i, m] of modes.entries()) {
    mode = m;
    const r = await bridge.notify({
      requestId: `fb-${i}`,
      filePath: insideMain,
      text: '@' + insideMain,
      nativeReference: { mention: '@' + insideMain, label: 'x.ts', lineText: '' }
    });
    assert.equal(r.ok, true, `mode ${m}`);
  }
  assert.deepEqual(labels, ['lib/x.ts', 'lib/x.ts', 'lib/x.ts', 'lib/x.ts']);
});

test('createSessionRootResolver handles sessions/agents registries, workingDirectory and header fallbacks safely', async (t) => {
  const mainRoot = path.join(os.tmpdir(), 'dsh-vsc-resolver-main');
  const wtRoot = path.join(mainRoot, '.agents', 'worktrees', 'feat-x');
  const wtOther = path.join(mainRoot, '.agents', 'worktrees', 'feat-y');

  // Full happy path through real bridge + createSessionRootResolver composition (same as index.js).
  const services = {
    sessions: {
      get(id) {
        if (id === 's-live') return { id: 's-live', header: { cwd: mainRoot } };
        return undefined;
      }
    },
    workingDirectory: {
      get(session) {
        return session.id === 's-live' ? wtRoot : undefined;
      }
    },
    agents: {
      get(id) {
        if (id === 's-via-agent') return { session: { id: 's-via-agent', header: { cwd: mainRoot } } };
        return undefined;
      }
    }
  };
  const fakeCtx = { get: (name) => services[name] };
  const resolver = createSessionRootResolver(fakeCtx);

  assert.equal(resolver('s-live'), wtRoot);
  assert.equal(resolver('s-via-agent'), mainRoot, 'falls back to agents registry session (header cwd when wd.get empty)');
  assert.equal(resolver('s-missing'), undefined);
  assert.equal(resolver(''), undefined);
  assert.equal(resolver(null), undefined);
  assert.equal(resolver(42), undefined);
  assert.equal(createSessionRootResolver({})('s-live'), undefined, 'ctx without get returns undefined');
  assert.equal(createSessionRootResolver({ get() { throw new Error('no svc'); } })('s-live'), undefined);
  assert.equal(createSessionRootResolver(undefined)('s-live'), undefined);

  // workingDirectory missing -> header.cwd; workingDirectory.get throwing or empty -> header.cwd.
  const headerSession = { id: 's-hdr', header: { cwd: mainRoot } };
  const noWdResolver = createSessionRootResolver({
    get(name) { return name === 'sessions' ? { get: () => headerSession } : undefined; }
  });
  assert.equal(noWdResolver('s-hdr'), mainRoot);
  const throwWdResolver = createSessionRootResolver({
    get(name) {
      if (name === 'sessions') return { get: () => headerSession };
      if (name === 'workingDirectory') return { get() { throw new Error('wd fail'); } };
      return undefined;
    }
  });
  assert.equal(throwWdResolver('s-hdr'), mainRoot);
  const noHeaderResolver = createSessionRootResolver({
    get(name) {
      if (name === 'sessions') return { get: () => ({ id: 's-nh' }) };
      if (name === 'workingDirectory') return { get: () => '' };
      return undefined;
    }
  });
  assert.equal(noHeaderResolver('s-nh'), undefined);

  // Live bridge integration with resolver composition and two distinct sessions on separate tabs.
  const servicesLive = {
    sessions: {
      get(id) {
        if (id === 'sess-A') return { id: 'sess-A', header: { cwd: mainRoot } };
        if (id === 'sess-B') return { id: 'sess-B', header: { cwd: mainRoot } };
        return undefined;
      }
    },
    workingDirectory: {
      get(session) {
        return session.id === 'sess-A' ? wtRoot : wtOther;
      }
    }
  };
  const bridge = createBridge({
    ackTimeoutMs: 300,
    totalTimeoutMs: 1000,
    resolveSessionRoot: createSessionRootResolver({ get: (name) => servicesLive[name] })
  });
  const server = await startServer(bridge);
  t.after(async () => { bridge.dispose(); await closeServer(server); });
  const port = server.address().port;
  let labelA;
  let labelB;
  const subA = await connectSubscriber(port, 'sess-A', mainRoot, async (m) => {
    labelA = m.nativeReference.label;
    await ack(port, m, true);
  });
  t.after(() => subA.close());
  await subA.hello;
  await waitFor(() => bridge.subscriberCount() === 1);

  const fa = path.join(wtRoot, 'a', 'f.ts');
  const ra = await bridge.notify({
    requestId: 'sess-a-label',
    filePath: fa,
    text: '@' + fa,
    nativeReference: { mention: '@' + fa, label: 'f.ts', lineText: '' }
  });
  assert.equal(ra.ok, true);
  assert.equal(labelA, 'a/f.ts');

  // Attach session B, focus it, and confirm its label uses wtOther while sess-A untouched.
  const subB = await connectSubscriber(port, 'sess-B', mainRoot, async (m) => {
    labelB = m.nativeReference.label;
    await ack(port, m, true);
  });
  t.after(() => subB.close());
  await subB.hello;
  await waitFor(() => bridge.subscriberCount() === 2);
  await delay(10);
  await reportPresence(port, (await subB.hello).subscriberId);

  const fb = path.join(wtOther, 'b', 'g.ts');
  const rb = await bridge.notify({
    requestId: 'sess-b-label',
    filePath: fb,
    text: '@' + fb,
    nativeReference: { mention: '@' + fb, label: 'g.ts', lineText: '' }
  });
  assert.equal(rb.ok, true);
  assert.equal(labelB, 'b/g.ts');
});
