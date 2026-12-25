import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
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

test('notify validates payload, absolute filePath, text and expiry, and ignores nativeReference', async () => {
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
    { ...base, text: 'a'.repeat(32 * 1024 + 1) }
  ];
  for (const payload of invalidCases) {
    assert.deepEqual(await bridge.notify(payload), { ok: false, reason: 'invalid', ambiguous: false });
  }
  assert.deepEqual(
    await bridge.notify({ ...base, nativeReference: { mention: 'not-a-mention', label: 123 } }),
    { ok: false, reason: 'no-subscriber', ambiguous: false },
    'malformed nativeReference is ignored as an unknown field, not rejected as invalid'
  );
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

test('notify forwards text and expiresAt over SSE and never includes nativeReference', async (t) => {
  const bridge = createBridge({ ackTimeoutMs: 200, totalTimeoutMs: 500 });
  const server = await startServer(bridge);
  t.after(async () => { bridge.dispose(); await closeServer(server); });
  const cwd = 'D:/repo';
  const received = [];
  const sub = await connectSubscriber(server.address().port, 'session-labels', cwd, async (message) => {
    received.push(message);
    await ack(server.address().port, message, true);
  });
  t.after(() => sub.close());
  await sub.hello;
  await waitFor(() => bridge.subscriberCount() === 1);

  const expiresAt = Date.now() + 2000;
  assert.deepEqual(await bridge.notify({
    requestId: 'plain-1',
    filePath: 'D:/repo/src/app.ts',
    text: '@src/app.ts#L12-30',
    nativeReference: { mention: '@D:/repo/src/app.ts', label: 'app.ts', lineText: '#L12-30' },
    expiresAt
  }), { ok: true });
  assert.deepEqual(await bridge.notify({
    requestId: 'plain-2',
    filePath: 'D:/other dir/other.ts',
    text: '@other file.ts#L3',
    nativeReference: 'malformed-but-ignored'
  }), { ok: true });

  await waitFor(() => received.length === 2);
  assert.equal(received[0].text, '@src/app.ts#L12-30');
  assert.equal('nativeReference' in received[0], false);
  assert.equal(received[0].expiresAt, expiresAt);
  assert.equal(typeof received[0].deliveryId, 'string');
  assert.equal(received[1].text, '@other file.ts#L3');
  assert.equal('nativeReference' in received[1], false);
  assert.equal(received[1].expiresAt, undefined);
});

test('focus switch selects receiving subscriber and SSE carries expiresAt', async (t) => {
  const bridge = createBridge({ ackTimeoutMs: 200, totalTimeoutMs: 500 });
  const server = await startServer(bridge);
  t.after(async () => { bridge.dispose(); await closeServer(server); });
  const port = server.address().port;
  const firstRoot = 'D:/dsh-first-root';
  const secondRoot = 'D:/dsh-second-root';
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
    nativeReference: { mention: `@${sharedFile}`, label: 'note.md', lineText: '#L3' },
    expiresAt
  });
  assert.deepEqual(r1, { ok: true });
  assert.equal(secondMessages.length, 1);
  assert.equal(firstMessages.length, 0);
  assert.equal(secondMessages[0].expiresAt, expiresAt);
  assert.equal(secondMessages[0].text, `@${sharedFile}`);
  assert.equal('nativeReference' in secondMessages[0], false);

  await delay(5);
  assert.equal((await reportPresence(port, firstHello.subscriberId)).status, 200);
  const r2 = await bridge.notify({
    requestId: 'r-label-a',
    filePath: sharedFile,
    text: `@${sharedFile}`,
    nativeReference: { mention: `@${sharedFile}`, label: 'note.md', lineText: '#L3' }
  });
  assert.deepEqual(r2, { ok: true });
  assert.equal(firstMessages.length, 1);
  assert.equal(firstMessages[0].expiresAt, undefined);
  assert.equal(firstMessages[0].text, `@${sharedFile}`);
  assert.equal('nativeReference' in firstMessages[0], false);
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

test('empty subscriber root is allowed over SSE while non-absolute non-empty root is rejected', async (t) => {
  const bridge = createBridge({ ackTimeoutMs: 100, totalTimeoutMs: 300 });
  const server = await startServer(bridge);
  t.after(async () => { bridge.dispose(); await closeServer(server); });
  const port = server.address().port;

  const seen = [];
  const emptyRootSub = await connectSubscriber(port, 's-empty-root', '', async (m) => {
    seen.push(m);
    await ack(port, m, true);
  });
  t.after(() => emptyRootSub.close());
  await emptyRootSub.hello;
  await waitFor(() => bridge.subscriberCount() === 1);

  assert.deepEqual(await bridge.notify({ requestId: 'r-empty-root', filePath: 'D:/x/a.ts', text: '@a.ts' }), { ok: true });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].text, '@a.ts');
});

test('back-to-back same-millisecond presence reports strictly prefer the last reporter (lastFocusSeq)', async (t) => {
  const bridge = createBridge({ ackTimeoutMs: 100, totalTimeoutMs: 300 });
  const server = await startServer(bridge);
  t.after(async () => { bridge.dispose(); await closeServer(server); });
  const port = server.address().port;

  const seen = [];
  const a = await connectSubscriber(port, 's-fa', 'D:/a', async (m) => { seen.push('a'); await ack(port, m, true); });
  const b = await connectSubscriber(port, 's-fb', 'D:/b', async (m) => { seen.push('b'); await ack(port, m, true); });
  t.after(() => { a.close(); b.close(); });
  const ah = await a.hello;
  const bh = await b.hello;
  await waitFor(() => bridge.subscriberCount() === 2);

  // Direct synchronous calls: guaranteed zero sleep between reports (same ms in practice).
  for (let round = 0; round < 5; round++) {
    bridge.acceptPresence({ subscriberId: ah.subscriberId });
    bridge.acceptPresence({ subscriberId: bh.subscriberId });
    assert.deepEqual(await bridge.notify({ requestId: `r-b-${round}`, filePath: 'D:/x.ts', text: '@x' }), { ok: true });
    bridge.acceptPresence({ subscriberId: bh.subscriberId });
    bridge.acceptPresence({ subscriberId: ah.subscriberId });
    assert.deepEqual(await bridge.notify({ requestId: `r-a-${round}`, filePath: 'D:/x.ts', text: '@x' }), { ok: true });
  }
  assert.deepEqual(seen, ['b', 'a', 'b', 'a', 'b', 'a', 'b', 'a', 'b', 'a']);
});

test('textForCandidate computes per-candidate text on internal retries and falls back safely', async (t) => {
  const bridge = createBridge({ ackTimeoutMs: 200, totalTimeoutMs: 600 });
  const server = await startServer(bridge);
  t.after(async () => { bridge.dispose(); await closeServer(server); });
  const port = server.address().port;

  const textsA = [];
  const textsB = [];
  let busyA = true;
  const a = await connectSubscriber(port, 's-ta', 'D:/a', async (m) => {
    textsA.push(m.text);
    await ack(port, m, !busyA, busyA ? 'busy' : undefined);
  });
  const b = await connectSubscriber(port, 's-tb', 'D:/b', async (m) => {
    textsB.push(m.text);
    await ack(port, m, true);
  });
  t.after(() => { a.close(); b.close(); });
  const ah = await a.hello;
  const bh = await b.hello;
  await waitFor(() => bridge.subscriberCount() === 2);
  bridge.acceptPresence({ subscriberId: ah.subscriberId }); // prefer A first

  const textForCandidate = (candidate) => (candidate.sessionId === 's-ta' ? '@rel/a.ts#L1' : '@D:\\full\\b.ts#L2');
  assert.deepEqual(
    await bridge.notify({ requestId: 'tpc-1', filePath: 'D:/x/a.ts', text: '@fallback#L9' }, { textForCandidate }),
    { ok: true }
  );
  assert.deepEqual(textsA, ['@rel/a.ts#L1'], 'candidate A got text computed for A');
  assert.deepEqual(textsB, ['@D:\\full\\b.ts#L2'], 'candidate B got its own recomputed text after A busy');

  // B now preferred; callback throwing -> falls back to validated payload.text.
  bridge.acceptPresence({ subscriberId: bh.subscriberId });
  assert.deepEqual(
    await bridge.notify(
      { requestId: 'tpc-throw', filePath: 'D:/x/a.ts', text: '@payload-fallback' },
      { textForCandidate: () => { throw new Error('callback boom'); } }
    ),
    { ok: true }
  );
  assert.equal(textsB.at(-1), '@payload-fallback');

  // Blank callback result -> falls back to payload.text.
  assert.deepEqual(
    await bridge.notify({ requestId: 'tpc-blank', filePath: 'D:/x/a.ts', text: '@payload-fallback' }, { textForCandidate: () => '   ' }),
    { ok: true }
  );
  assert.equal(textsB.at(-1), '@payload-fallback');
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

test('createSessionRootResolver prefers workingDirectory, falls back to header.cwd and agents registry safely', () => {
  const mainRoot = path.resolve('/tmp/dsh-ws-main');
  const wtRoot = path.join(mainRoot, '.agents', 'worktrees', 'feat');
  const services = {
    sessions: {
      get(id) {
        if (id === 's-live') return { id: 's-live', header: { cwd: mainRoot } };
        if (id === 's-hdr-only') return { id: 's-hdr-only', header: { cwd: mainRoot } };
        if (id === 's-no-hdr') return { id: 's-no-hdr', header: {} };
        return undefined;
      }
    },
    workingDirectory: {
      get(session) {
        if (session.id === 's-live') return wtRoot;
        if (session.id === 's-throw-wd') throw new Error('wd failed');
        return '';
      }
    },
    agents: {
      get(id) {
        if (id === 's-via-agent') return { session: { id: 's-via-agent', header: { cwd: mainRoot } } };
        return undefined;
      }
    }
  };
  const resolver = createSessionRootResolver({ get: (name) => services[name] });

  assert.equal(resolver('s-live'), wtRoot, 'workingDirectory overrides immutable header.cwd');
  assert.equal(resolver('s-via-agent'), mainRoot, 'agents registry fallback uses header.cwd when wd empty');
  assert.equal(resolver('s-hdr-only'), mainRoot, 'empty workingDirectory falls back to header.cwd');
  assert.equal(resolver('s-no-hdr'), undefined);
  assert.equal(resolver('s-missing'), undefined);
  assert.equal(resolver(''), undefined);
  assert.equal(resolver(null), undefined);
  assert.equal(resolver(42), undefined);
  assert.equal(createSessionRootResolver({})('s-live'), undefined, 'ctx without get returns undefined');
  assert.equal(createSessionRootResolver({ get() { throw new Error('no svc'); } })('s-live'), undefined);
  assert.equal(createSessionRootResolver(undefined)('s-live'), undefined);

  // workingDirectory.get throwing still falls back to header.cwd via safeInvoke.
  const throwWdResolver = createSessionRootResolver({
    get(name) {
      if (name === 'sessions') return { get: () => ({ id: 's-throw-wd', header: { cwd: mainRoot } }) };
      if (name === 'workingDirectory') return { get() { throw new Error('boom'); } };
      return undefined;
    }
  });
  assert.equal(throwWdResolver('s-throw-wd'), mainRoot);
});
