import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import path from 'node:path';
import { PROTOCOL_SPEC_URL, PROTOCOL_VERSION, defaultAmbiguous } from './upstream.js';

export { PROTOCOL_SPEC_URL, PROTOCOL_VERSION };

export const ROUTES = {
  events: '/dsh-vscode-connector/events',
  ack: '/dsh-vscode-connector/ack',
  presence: '/dsh-vscode-connector/presence'
};

const MAX_BODY_BYTES = 64 * 1024;
const MAX_TEXT_LENGTH = 32 * 1024;
const MAX_ID_LENGTH = 200;
const MAX_NATIVE_LABEL_LENGTH = 4096;
const DEFAULT_ACK_TIMEOUT_MS = 1500;
const DEFAULT_TOTAL_TIMEOUT_MS = 2500;
const DEFAULT_HEARTBEAT_MS = 15000;
const REASON_TOKEN_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,199}$/;

export const NATIVE_LIMITS = Object.freeze({
  maxBodyBytes: MAX_BODY_BYTES,
  maxTextLength: MAX_TEXT_LENGTH,
  maxIdLength: MAX_ID_LENGTH,
  maxNativeLabelLength: MAX_NATIVE_LABEL_LENGTH,
  heartbeatMs: DEFAULT_HEARTBEAT_MS
});

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function writeJson(res, status, body) {
  if (res.headersSent) {
    if (!res.writableEnded) res.end();
    return;
  }
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store'
  });
  res.end(payload);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let tooLarge = false;
    req.on('data', (chunk) => {
      if (tooLarge) return;
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        tooLarge = true;
        chunks.length = 0;
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (tooLarge) {
        reject(Object.assign(new Error('Request body too large'), { status: 413 }));
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(Object.assign(new Error('Invalid JSON body'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function isAbsolutePath(value) {
  if (typeof value !== 'string' || value.length === 0) return false;
  return path.isAbsolute(value) || /^[a-zA-Z]:[\\/]/.test(value);
}

function validIdentifier(value, maxLength) {
  return typeof value === 'string' && value.length > 0 && value.length <= maxLength;
}

function validReasonToken(value) {
  return typeof value === 'string' && REASON_TOKEN_RE.test(value);
}

function relativeInside(root, filePath) {
  if (typeof root !== 'string' || root.length === 0) return undefined;
  const relative = path.relative(path.resolve(root), path.resolve(filePath));
  if (!relative
    || relative === '.'
    || relative === '..'
    || relative.startsWith(`..${path.sep}`)
    || path.isAbsolute(relative)) {
    return undefined;
  }
  return relative;
}

function nativeLabelFor(root, filePath, fallback) {
  const inWorkingDirectory = relativeInside(root, filePath);
  let label;
  if (inWorkingDirectory !== undefined) {
    label = inWorkingDirectory.split(path.sep).join('/');
  } else {
    const inHome = relativeInside(homedir(), filePath);
    label = inHome !== undefined
      ? `~/${inHome.split(path.sep).join('/')}`
      : path.normalize(filePath);
  }
  if (label.length > MAX_NATIVE_LABEL_LENGTH || /[\r\n]/.test(label)) return fallback;
  return label;
}

function sseFrame(event, data) {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

/**
 * In-process Host-side hub for DSH browser composer subscribers. Only browser
 * tabs authenticated through DSH's own webServer (auth: 'required') connect
 * here; cross-application traffic arrives from upstream.js, never from VS Code.
 */
export function createBridge(options = {}) {
  const ackTimeoutMs = options.ackTimeoutMs ?? DEFAULT_ACK_TIMEOUT_MS;
  const totalTimeoutMs = options.totalTimeoutMs ?? DEFAULT_TOTAL_TIMEOUT_MS;
  const heartbeatMs = options.heartbeatMs ?? DEFAULT_HEARTBEAT_MS;
  const resolveSessionRoot = typeof options.resolveSessionRoot === 'function'
    ? options.resolveSessionRoot
    : undefined;
  const subscribers = new Map();
  const pending = new Map();
  const inFlightRequests = new Set();
  const changeListeners = new Set();
  let disposed = false;
  let sequence = 0;

  function notifyChangeListeners() {
    for (const listener of [...changeListeners]) {
      try {
        listener(subscribers.size);
      } catch {
        // Listener failures never disturb bridge state.
      }
    }
  }

  function sendEvent(subscriber, event, data) {
    if (subscriber.closed || subscriber.res.writableEnded || subscriber.res.destroyed) return false;
    try {
      return subscriber.res.write(sseFrame(event, data));
    } catch {
      return false;
    }
  }

  function settle(entry, outcome) {
    if (entry.settled) return;
    entry.settled = true;
    clearTimeout(entry.timer);
    if (entry.cleanup) {
      try {
        entry.cleanup();
      } catch {
        // Ignore listener cleanup errors.
      }
      entry.cleanup = null;
    }
    if (pending.get(entry.deliveryId) === entry) {
      pending.delete(entry.deliveryId);
    }
    entry.resolve(outcome);
  }

  function closeSubscriber(subscriber) {
    if (subscriber.closed) return;
    subscriber.closed = true;
    clearInterval(subscriber.heartbeat);
    const removed = subscribers.delete(subscriber.id);
    for (const entry of [...pending.values()]) {
      if (entry.subscriberId !== subscriber.id) continue;
      // The client may have inserted just before the connection dropped.
      settle(entry, { ok: false, reason: 'connection-lost', ambiguous: true });
    }
    if (!subscriber.res.writableEnded) {
      try {
        subscriber.res.end();
      } catch {
        // The socket is already gone.
      }
    }
    if (removed) notifyChangeListeners();
  }

  function deliveryCandidates() {
    return [...subscribers.values()]
      .filter((subscriber) => !subscriber.closed)
      .sort((left, right) => right.lastFocusedAt - left.lastFocusedAt
        || right.lastActivityAt - left.lastActivityAt
        || right.sequence - left.sequence);
  }

  function deliverTo(subscriber, message, timeoutMs, signal) {
    return new Promise((resolve) => {
      if (subscriber.closed) {
        resolve({ ok: false, reason: 'unavailable', ambiguous: false });
        return;
      }
      if (signal && signal.aborted) {
        resolve({ ok: false, reason: 'unavailable', ambiguous: false });
        return;
      }
      if (timeoutMs <= 0) {
        resolve({ ok: false, reason: 'timeout', ambiguous: true });
        return;
      }
      const deliveryId = randomUUID();
      const entry = {
        deliveryId,
        requestId: message.requestId,
        subscriberId: subscriber.id,
        settled: false,
        resolve,
        timer: undefined,
        cleanup: null
      };
      pending.set(deliveryId, entry);
      if (signal) {
        const onAbort = () => {
          settle(entry, { ok: false, reason: 'connection-lost', ambiguous: true });
        };
        entry.cleanup = () => signal.removeEventListener('abort', onAbort);
        signal.addEventListener('abort', onAbort, { once: true });
        if (signal.aborted) {
          settle(entry, { ok: false, reason: 'connection-lost', ambiguous: true });
          return;
        }
      }
      entry.timer = setTimeout(() => {
        settle(entry, { ok: false, reason: 'timeout', ambiguous: true });
      }, timeoutMs);
      entry.timer.unref?.();
      subscriber.lastActivityAt = Date.now();
      const sent = sendEvent(subscriber, 'insert', { ...message, deliveryId });
      if (!sent) {
        settle(entry, { ok: false, reason: 'connection-lost', ambiguous: true });
        closeSubscriber(subscriber);
      }
    });
  }

  async function notify(payload, optionsForCall = {}) {
    if (disposed) return { ok: false, reason: 'disposed', ambiguous: true };
    if (!isRecord(payload)
      || !validIdentifier(payload.requestId, MAX_ID_LENGTH)
      || !validIdentifier(payload.filePath, 4096)
      || !isAbsolutePath(payload.filePath)
      || typeof payload.text !== 'string'
      || payload.text.trim().length === 0
      || payload.text.length > MAX_TEXT_LENGTH) {
      return { ok: false, reason: 'invalid', ambiguous: false };
    }
    let nativeReference;
    if (payload.nativeReference !== undefined) {
      const candidate = payload.nativeReference;
      if (!isRecord(candidate)
        || !validIdentifier(candidate.mention, 4096)
        || !candidate.mention.startsWith('@')
        || /[\r\n]/.test(candidate.mention)
        || !validIdentifier(candidate.label, MAX_NATIVE_LABEL_LENGTH)
        || /[\r\n]/.test(candidate.label)
        || typeof candidate.lineText !== 'string'
        || candidate.lineText.length > 200
        || /[\r\n]/.test(candidate.lineText)) {
        return { ok: false, reason: 'invalid', ambiguous: false };
      }
      nativeReference = {
        mention: candidate.mention,
        label: candidate.label,
        lineText: candidate.lineText
      };
    }
    if (typeof payload.expiresAt === 'number' && Date.now() >= payload.expiresAt) {
      return { ok: false, reason: 'expired', ambiguous: false };
    }
    const externalSignal = optionsForCall.signal
      && typeof optionsForCall.signal.addEventListener === 'function'
      ? optionsForCall.signal
      : undefined;
    if (externalSignal?.aborted) {
      return { ok: false, reason: 'unavailable', ambiguous: false };
    }
    if (inFlightRequests.has(payload.requestId)) {
      return { ok: false, reason: 'busy', ambiguous: false };
    }
    const candidates = deliveryCandidates();
    if (candidates.length === 0) {
      return { ok: false, reason: 'no-subscriber', ambiguous: false };
    }

    const startedAt = Date.now();
    const budgetMs = optionsForCall.totalTimeoutMs ?? optionsForCall.timeoutMs ?? totalTimeoutMs;
    inFlightRequests.add(payload.requestId);
    let lastReason = 'no-subscriber';
    // Per-notify cache only: never cache across deliveries so switching into or
    // out of a worktree takes effect on the very next reference.
    const effectiveRootCache = new Map();
    const rootForCandidate = (candidate) => {
      if (effectiveRootCache.has(candidate.sessionId)) {
        return effectiveRootCache.get(candidate.sessionId);
      }
      let resolved;
      if (resolveSessionRoot) {
        try {
          const value = resolveSessionRoot(candidate.sessionId);
          if (typeof value === 'string' && value.length > 0) resolved = value;
        } catch {
          // Fall back to the subscriber's root below.
        }
      }
      const effectiveRoot = resolved ?? candidate.root;
      effectiveRootCache.set(candidate.sessionId, effectiveRoot);
      return effectiveRoot;
    };
    try {
      for (const candidate of candidates) {
        if (candidate.closed) continue;
        if (externalSignal?.aborted) {
          return { ok: false, reason: 'unavailable', ambiguous: false };
        }
        if (typeof payload.expiresAt === 'number' && Date.now() >= payload.expiresAt) {
          return { ok: false, reason: 'expired', ambiguous: false };
        }
        const remaining = budgetMs - (Date.now() - startedAt);
        if (remaining <= 0) {
          return { ok: false, reason: 'timeout', ambiguous: true };
        }
        const candidateNative = nativeReference
          ? {
              ...nativeReference,
              label: nativeLabelFor(rootForCandidate(candidate), payload.filePath, nativeReference.label)
            }
          : undefined;
        const message = {
          requestId: payload.requestId,
          filePath: payload.filePath,
          text: payload.text,
          ...(candidateNative ? { nativeReference: candidateNative } : {}),
          ...(typeof payload.expiresAt === 'number' ? { expiresAt: payload.expiresAt } : {})
        };
        const outcome = await deliverTo(
          candidate,
          message,
          Math.min(ackTimeoutMs, remaining),
          externalSignal
        );
        if (outcome.ok) return { ok: true };
        if (outcome.ambiguous) {
          return { ok: false, reason: outcome.reason, ambiguous: true };
        }
        lastReason = outcome.reason || 'refused';

        if (externalSignal?.aborted) {
          return { ok: false, reason: 'unavailable', ambiguous: false };
        }
        if (typeof payload.expiresAt === 'number' && Date.now() >= payload.expiresAt) {
          return { ok: false, reason: 'expired', ambiguous: false };
        }
        if (budgetMs - (Date.now() - startedAt) <= 0) {
          return { ok: false, reason: 'timeout', ambiguous: true };
        }
      }
      return { ok: false, reason: lastReason, ambiguous: false };
    } finally {
      inFlightRequests.delete(payload.requestId);
    }
  }

  function acceptSubscriber(req, res, url) {
    if (disposed) {
      writeJson(res, 503, { ok: false, reason: 'disposed' });
      return;
    }
    const sessionId = url.searchParams.get('sessionId') ?? '';
    const root = url.searchParams.get('root') ?? '';
    if (!validIdentifier(sessionId, MAX_ID_LENGTH) || !isAbsolutePath(root)) {
      writeJson(res, 400, { ok: false, reason: 'invalid-subscriber' });
      return;
    }
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-store, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no'
    });
    res.flushHeaders?.();
    res.write('retry: 1000\n\n');
    const subscriber = {
      id: randomUUID(),
      sessionId,
      root,
      res,
      connectedAt: Date.now(),
      lastActivityAt: Date.now(),
      lastFocusedAt: 0,
      sequence: ++sequence,
      closed: false,
      heartbeat: undefined
    };
    subscribers.set(subscriber.id, subscriber);
    subscriber.heartbeat = setInterval(() => {
      if (subscriber.closed || subscriber.res.writableEnded) {
        closeSubscriber(subscriber);
        return;
      }
      try {
        subscriber.res.write(': keepalive\n\n');
      } catch {
        closeSubscriber(subscriber);
      }
    }, heartbeatMs);
    subscriber.heartbeat.unref?.();
    sendEvent(subscriber, 'hello', { subscriberId: subscriber.id, sessionId, root });
    const cleanup = () => closeSubscriber(subscriber);
    req.on('close', cleanup);
    res.on('close', cleanup);
    res.on('error', cleanup);
    notifyChangeListeners();
  }

  function acceptAck(payload) {
    if (!isRecord(payload)
      || !validIdentifier(payload.deliveryId, MAX_ID_LENGTH)
      || !validIdentifier(payload.requestId, MAX_ID_LENGTH)
      || typeof payload.ok !== 'boolean'
      || (payload.reason !== undefined && !validReasonToken(payload.reason))) {
      return { status: 400, body: { ok: false, reason: 'invalid-ack' } };
    }
    const entry = pending.get(payload.deliveryId);
    if (!entry || entry.requestId !== payload.requestId || entry.settled) {
      return { status: 404, body: { ok: false, reason: 'unknown-delivery' } };
    }
    if (payload.ok) {
      settle(entry, { ok: true });
    } else {
      const reason = validReasonToken(payload.reason) ? payload.reason : 'refused';
      // Known non-ambiguous nacks keep ambiguous:false; partial-* and unknown
      // reasons fail safe with ambiguous:true (see spec §9.4 default table).
      settle(entry, { ok: false, reason, ambiguous: defaultAmbiguous(reason) });
    }
    return { status: 200, body: { ok: true } };
  }

  function acceptPresence(payload) {
    if (!isRecord(payload) || !validIdentifier(payload.subscriberId, MAX_ID_LENGTH)) {
      return { status: 400, body: { ok: false, reason: 'invalid-presence' } };
    }
    const subscriber = subscribers.get(payload.subscriberId);
    if (!subscriber || subscriber.closed) {
      return { status: 404, body: { ok: false, reason: 'unknown-subscriber' } };
    }
    const now = Date.now();
    subscriber.lastFocusedAt = now;
    subscriber.lastActivityAt = now;
    return { status: 200, body: { ok: true } };
  }

  function health() {
    const sessions = new Set([...subscribers.values()].map((subscriber) => subscriber.sessionId));
    return {
      ok: !disposed,
      clients: subscribers.size,
      sessions: sessions.size
    };
  }

  function subscriberCount() {
    return subscribers.size;
  }

  function onDidChangeSubscribers(listener) {
    if (typeof listener !== 'function' || disposed) return () => {};
    changeListeners.add(listener);
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      changeListeners.delete(listener);
    };
  }

  function handleEventsRequest(req, res) {
    if (req.method !== 'GET') {
      res.setHeader?.('allow', 'GET');
      writeJson(res, 405, { ok: false, reason: 'method-not-allowed' });
      return;
    }
    const url = new URL(req.url ?? ROUTES.events, 'http://127.0.0.1');
    acceptSubscriber(req, res, url);
  }

  async function handleAckRequest(req, res) {
    if (req.method !== 'POST') {
      res.setHeader?.('allow', 'POST');
      writeJson(res, 405, { ok: false, reason: 'method-not-allowed' });
      return;
    }
    let payload;
    try {
      payload = await readJsonBody(req);
    } catch (error) {
      writeJson(res, error?.status ?? 400, { ok: false, reason: 'invalid-body' });
      return;
    }
    const result = acceptAck(payload);
    writeJson(res, result.status, result.body);
  }

  async function handlePresenceRequest(req, res) {
    if (req.method !== 'POST') {
      res.setHeader?.('allow', 'POST');
      writeJson(res, 405, { ok: false, reason: 'method-not-allowed' });
      return;
    }
    let payload;
    try {
      payload = await readJsonBody(req);
    } catch (error) {
      writeJson(res, error?.status ?? 400, { ok: false, reason: 'invalid-body' });
      return;
    }
    const result = acceptPresence(payload);
    writeJson(res, result.status, result.body);
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    for (const entry of [...pending.values()]) {
      settle(entry, { ok: false, reason: 'disposed', ambiguous: true });
    }
    for (const subscriber of [...subscribers.values()]) {
      closeSubscriber(subscriber);
    }
    subscribers.clear();
    pending.clear();
    inFlightRequests.clear();
    changeListeners.clear();
  }

  return {
    notify,
    health,
    subscriberCount,
    onDidChangeSubscribers,
    acceptAck,
    acceptPresence,
    handleEventsRequest,
    handleAckRequest,
    handlePresenceRequest,
    dispose
  };
}
