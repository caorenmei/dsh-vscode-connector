import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

export const PROTOCOL_VERSION = 1;
export const PROTOCOL_SPEC_URL = 'https://github.com/caorenmei/vscode-agent-bridge/blob/main/docs/PROTOCOL.md';
export const DEFAULT_HEARTBEAT_MS = 15000;

const DESCRIPTOR_FILE_RE = /^\d+\.json$/;
const REASON_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const MAX_COMPLETED_REQUESTS = 300;
const MAX_ID_LENGTH = 200;

// Spec §9.4: only these reasons prove that nothing was written to an input box.
const NON_AMBIGUOUS_REASONS = new Set([
  'busy',
  'no-input',
  'composer-not-found',
  'stale-session',
  'draft-changed',
  'no-native-input',
  'native-error',
  'no-subscriber',
  'expired',
  'refused',
  'unavailable'
]);

export function defaultAmbiguous(reason) {
  if (typeof reason !== 'string') return true;
  return !NON_AMBIGUOUS_REASONS.has(reason);
}

export function sanitizeReason(reason) {
  if (typeof reason !== 'string') return 'unavailable';
  const lower = reason.trim().toLowerCase();
  if (REASON_RE.test(lower)) return lower;
  const slug = lower
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+/, '')
    .slice(0, 64)
    .replace(/-+$/, '');
  if (REASON_RE.test(slug)) return slug;
  return lower.length === 0 ? 'unavailable' : 'refused';
}

export function defaultDiscoveryDir() {
  return path.join(os.homedir(), '.vscode-agent-bridge', 'ide');
}

export function resolveDiscoveryDir(explicitDir) {
  if (typeof explicitDir === 'string' && explicitDir.trim().length > 0) return explicitDir;
  const envDir = process.env.VSCODE_AGENT_BRIDGE_DISCOVERY_DIR;
  if (typeof envDir === 'string' && envDir.trim().length > 0) return envDir;
  return defaultDiscoveryDir();
}

export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return Boolean(error && error.code === 'EPERM');
  }
}

export function isValidDescriptorOrigin(origin, port) {
  if (typeof origin !== 'string' || origin.length === 0) return false;
  if (!Number.isInteger(port) || port < 1 || port > 65535) return false;
  let url;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }
  return url.protocol === 'http:'
    && url.hostname === '127.0.0.1'
    && url.port !== ''
    && Number(url.port) === port
    && (url.pathname === '' || url.pathname === '/')
    && url.username === ''
    && url.password === ''
    && url.search === ''
    && url.hash === '';
}

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function parseDescriptor(text, options = {}) {
  let data;
  if (typeof text === 'string') {
    try {
      data = JSON.parse(text);
    } catch {
      return null;
    }
  } else {
    data = text;
  }
  const selfPid = options.selfPid ?? process.pid;
  const alive = typeof options.pidAlive === 'function' ? options.pidAlive : pidAlive;

  if (!isRecord(data)) return null;
  if (data.app !== 'vscode-agent-bridge') return null;
  if (!Number.isInteger(data.protocolVersion) || data.protocolVersion !== PROTOCOL_VERSION) return null;
  if (!Number.isInteger(data.pid) || data.pid <= 0 || data.pid === selfPid) return null;
  if (!alive(data.pid)) return null;
  if (!Number.isInteger(data.port) || data.port < 1 || data.port > 65535) return null;
  if (!isValidDescriptorOrigin(data.origin, data.port)) return null;
  if (typeof data.token !== 'string' || data.token.length < 32) return null;
  if (!Array.isArray(data.workspaceFolders)
    || !data.workspaceFolders.every((folder) => typeof folder === 'string' && folder.length > 0)) {
    return null;
  }
  if (typeof data.startedAt !== 'number' || !Number.isFinite(data.startedAt)) return null;
  return data;
}

/**
 * Reads <pid>.json descriptors from the discovery directory. Read-only: the
 * connector never creates, edits, renames, or deletes discovery files.
 */
export function listDescriptors(discoveryDir, options = {}) {
  const dir = resolveDiscoveryDir(discoveryDir);
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const byOrigin = new Map();
  for (const entry of entries) {
    if (!entry || !entry.isFile() || !DESCRIPTOR_FILE_RE.test(entry.name)) continue;
    let text;
    try {
      text = fs.readFileSync(path.join(dir, entry.name), 'utf8');
    } catch {
      continue;
    }
    const descriptor = parseDescriptor(text, options);
    if (!descriptor) continue;
    const existing = byOrigin.get(descriptor.origin);
    if (!existing || descriptor.startedAt > existing.startedAt) {
      byOrigin.set(descriptor.origin, descriptor);
    }
  }
  return [...byOrigin.values()].sort((left, right) =>
    right.startedAt - left.startedAt || right.pid - left.pid);
}

/**
 * Outbound Agent Bridge Protocol v1 client. It owns no DSH ctx references and
 * never listens on a TCP port or writes discovery files; it only dials the VS
 * Code loopback HTTP servers advertised on disk. Calls `deliver(msg, { signal,
 * origin })` for actual insertion work and handles connect/ready/ack framing,
 * watchdog, header/ready timeouts, dedupe, and backoff.
 */
export function createUpstreamClient(options = {}) {
  const deliverFn = typeof options.onInsert === 'function'
    ? options.onInsert
    : options.deliver;
  if (typeof deliverFn !== 'function') {
    throw new Error('createUpstreamClient requires a deliver or onInsert function');
  }

  const agent = options.agent ?? 'dsh';
  const label = options.label ?? 'DSH';
  const instanceId = options.instanceId ?? crypto.randomUUID();
  const pid = options.pid ?? process.pid;
  const selfPid = options.selfPid ?? process.pid;
  const workspacePolicy = options.workspacePolicy ?? 'any';
  const capabilities = Array.isArray(options.capabilities) ? options.capabilities : ['insert'];
  const rescanIntervalMs = options.rescanIntervalMs ?? 3000;
  const requestTimeoutMs = options.requestTimeoutMs ?? 5000;
  const readyTimeoutMs = options.readyTimeoutMs ?? 5000;
  const ackTimeoutMs = options.ackTimeoutMs ?? 2000;
  const disconnectTimeoutMs = options.disconnectTimeoutMs ?? 1000;
  const initialBackoffMs = options.initialBackoffMs ?? 1000;
  const maxBackoffMs = options.maxBackoffMs ?? 15000;
  const protocolMismatchBackoffMs = options.protocolMismatchBackoffMs ?? 60000;
  const useJitter = options.jitter !== false;
  const heartbeatTimeoutMs = typeof options.heartbeatTimeoutMs === 'number' && options.heartbeatTimeoutMs > 0
    ? options.heartbeatTimeoutMs
    : null;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const logger = typeof options.debugLog === 'function' ? options.debugLog : null;

  function safeDebug(message, meta) {
    if (!logger) return;
    try {
      // Only metadata is passed; token and Authorization headers are never logged.
      logger(message, meta);
    } catch {
      // Logging must never affect connection state.
    }
  }

  let running = false;
  let scanTimer = null;
  const records = new Map();
  const ackControllers = new Set();
  const completedRequestIds = new Set();
  const inFlightRequestIds = new Set();

  function currentWorkspaceRoots() {
    let roots = [];
    if (typeof options.getWorkspaceRoots === 'function') {
      try {
        const value = options.getWorkspaceRoots();
        if (Array.isArray(value)) roots = value;
      } catch {
        roots = [];
      }
    } else if (Array.isArray(options.workspaceRoots)) {
      roots = options.workspaceRoots;
    }
    return roots
      .filter((item) => typeof item === 'string' && item.length > 0 && item.length <= 4096)
      .slice(0, 32);
  }

  function jitterDelay(baseMs) {
    if (!useJitter) return baseMs;
    return Math.round(baseMs * (1 + Math.random() * 0.2));
  }

  function clearRecordTimers(record) {
    if (record.retryTimer) {
      clearTimeout(record.retryTimer);
      record.retryTimer = null;
    }
    if (record.watchdogTimer) {
      clearTimeout(record.watchdogTimer);
      record.watchdogTimer = null;
    }
    if (record.readyTimer) {
      clearTimeout(record.readyTimer);
      record.readyTimer = null;
    }
  }

  function isCurrent(record, generation) {
    return running
      && !record.stopped
      && records.get(record.origin) === record
      && record.generation === generation;
  }

  async function postJson(origin, pathname, token, body, timeoutMs, trackInAckSet) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref?.();
    if (trackInAckSet) ackControllers.add(controller);
    try {
      await fetchImpl(`${origin}${pathname}`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json'
        },
        body: JSON.stringify(body),
        signal: controller.signal
      });
    } catch {
      // Best-effort POST: 404 unknown-delivery, timeouts, and network failures are terminal.
    } finally {
      clearTimeout(timer);
      if (trackInAckSet) ackControllers.delete(controller);
    }
  }

  function sendAck(origin, token, body) {
    return postJson(origin, '/v1/ack', token, body, ackTimeoutMs, true);
  }

  function sendDisconnect(origin, token, sessionId) {
    if (typeof sessionId !== 'string' || sessionId.length < 1 || sessionId.length > MAX_ID_LENGTH) {
      return Promise.resolve();
    }
    return postJson(origin, '/v1/disconnect', token, { sessionId }, disconnectTimeoutMs, false);
  }

  function findFreshDescriptor(origin) {
    const dir = resolveDiscoveryDir(options.discoveryDir);
    const all = listDescriptors(dir, { selfPid, pidAlive: options.pidAlive });
    return all.find((item) => item.origin === origin) || null;
  }

  function rememberCompleted(requestId) {
    completedRequestIds.add(requestId);
    while (completedRequestIds.size > MAX_COMPLETED_REQUESTS) {
      const oldest = completedRequestIds.values().next().value;
      if (typeof oldest !== 'string') break;
      completedRequestIds.delete(oldest);
    }
  }

  async function processInsert(attempt, dataText) {
    let msg;
    try {
      msg = JSON.parse(dataText);
    } catch {
      return;
    }
    if (!isRecord(msg)) return;
    if (typeof msg.requestId !== 'string' || msg.requestId.length < 1 || msg.requestId.length > MAX_ID_LENGTH) return;
    if (typeof msg.deliveryId !== 'string' || msg.deliveryId.length < 1 || msg.deliveryId.length > MAX_ID_LENGTH) return;

    const { origin, token, controller } = attempt;
    const { requestId, deliveryId } = msg;

    if (typeof msg.expiresAt === 'number' && Date.now() >= msg.expiresAt) {
      await sendAck(origin, token, { deliveryId, requestId, ok: false, reason: 'expired', ambiguous: false });
      return;
    }
    if (completedRequestIds.has(requestId)) {
      await sendAck(origin, token, { deliveryId, requestId, ok: true });
      return;
    }
    if (inFlightRequestIds.has(requestId)) {
      await sendAck(origin, token, { deliveryId, requestId, ok: false, reason: 'busy', ambiguous: false });
      return;
    }

    inFlightRequestIds.add(requestId);
    let result;
    try {
      result = await deliverFn(msg, { signal: controller.signal, origin });
    } catch {
      result = { ok: false, reason: 'client-error', ambiguous: true };
    } finally {
      inFlightRequestIds.delete(requestId);
    }

    if (result && result.ok === true) {
      rememberCompleted(requestId);
      await sendAck(origin, token, { deliveryId, requestId, ok: true });
      return;
    }
    const rawReason = result && typeof result.reason === 'string' && result.reason.length > 0
      ? result.reason
      : 'refused';
    const reason = sanitizeReason(rawReason);
    const ambiguous = typeof result?.ambiguous === 'boolean'
      ? result.ambiguous
      : defaultAmbiguous(reason);
    await sendAck(origin, token, { deliveryId, requestId, ok: false, reason, ambiguous });
  }

  function teardownRecord(record, notifyServer = true) {
    record.stopped = true;
    record.generation += 1;
    clearRecordTimers(record);
    const sessionId = record.sessionId;
    const token = record.token;
    const origin = record.origin;
    record.sessionId = null;
    record.connected = false;
    record.connecting = false;
    const controller = record.controller;
    record.controller = null;
    if (controller) {
      try {
        controller.abort();
      } catch {
        // Already aborted.
      }
    }
    if (records.get(record.origin) === record) {
      records.delete(record.origin);
    }
    if (notifyServer && sessionId) {
      return sendDisconnect(origin, token, sessionId);
    }
    return Promise.resolve();
  }

  async function runConnection(record) {
    const generation = ++record.generation;
    record.stopped = false;
    record.connecting = true;
    record.connected = false;
    record.sessionId = null;

    const descriptor = findFreshDescriptor(record.origin);
    if (!descriptor || !isCurrent(record, generation)) {
      if (isCurrent(record, generation)) {
        teardownRecord(record, true);
      }
      return;
    }

    record.token = descriptor.token;
    const attemptToken = descriptor.token;
    const controller = new AbortController();
    record.controller = controller;
    record.lastSeenAt = Date.now();
    record.heartbeatMs = DEFAULT_HEARTBEAT_MS;
    let protocolMismatch = false;
    let reader = null;

    const attempt = { origin: record.origin, token: attemptToken, controller, insertQueue: Promise.resolve() };

    const headerTimer = setTimeout(() => {
      safeDebug('upstream connect header timeout', { origin: record.origin });
      controller.abort();
    }, requestTimeoutMs);
    headerTimer.unref?.();

    try {
      let response;
      try {
        response = await fetchImpl(`${record.origin}/v1/connect`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${attemptToken}`,
            'content-type': 'application/json',
            accept: 'text/event-stream'
          },
          body: JSON.stringify({
            protocolVersion: PROTOCOL_VERSION,
            agent,
            instanceId,
            pid,
            workspaceRoots: currentWorkspaceRoots(),
            workspacePolicy,
            capabilities,
            label
          }),
          signal: controller.signal
        });
      } finally {
        // Header timeout ends as soon as response headers arrive (spec §8.3).
        clearTimeout(headerTimer);
      }

      if (!isCurrent(record, generation)) {
        try { await response.body?.cancel?.(); } catch { /* ignore */ }
        return;
      }

      const contentType = String(response.headers?.get?.('content-type') || '').toLowerCase();
      if (!response.ok || !contentType.includes('text/event-stream')) {
        try { await response.body?.cancel?.(); } catch { /* ignore */ }
        if (response.status === 426) protocolMismatch = true;
        throw Object.assign(new Error(`connect failed: HTTP ${response.status}`), { status: response.status });
      }
      if (!response.body || typeof response.body.getReader !== 'function') {
        throw new Error('connect response has no readable stream');
      }

      record.lastSeenAt = Date.now();

      record.readyTimer = setTimeout(() => {
        safeDebug('upstream ready timeout', { origin: record.origin });
        controller.abort();
      }, readyTimeoutMs);
      record.readyTimer.unref?.();

      const scheduleWatchdog = () => {
        const threshold = heartbeatTimeoutMs !== null
          ? heartbeatTimeoutMs
          : Math.max(2.5 * record.heartbeatMs, 10000);
        record.watchdogTimer = setTimeout(() => {
          if (!isCurrent(record, generation) || controller.signal.aborted) return;
          const currentThreshold = heartbeatTimeoutMs !== null
            ? heartbeatTimeoutMs
            : Math.max(2.5 * record.heartbeatMs, 10000);
          if (Date.now() - record.lastSeenAt > currentThreshold) {
            safeDebug('upstream heartbeat timeout', { origin: record.origin });
            controller.abort();
            return;
          }
          scheduleWatchdog();
        }, Math.max(20, Math.min(1000, threshold / 4)));
        record.watchdogTimer.unref?.();
      };
      scheduleWatchdog();

      const handleEvent = (type, dataText) => {
        if (type === 'ready') {
          let ready;
          try { ready = JSON.parse(dataText); } catch { return; }
          if (!isRecord(ready)) return;
          if (ready.protocolVersion !== PROTOCOL_VERSION) {
            if (typeof ready.protocolVersion === 'number') {
              protocolMismatch = true;
              controller.abort();
            }
            return;
          }
          if (typeof ready.sessionId !== 'string' || ready.sessionId.length === 0) return;
          record.sessionId = ready.sessionId;
          record.connected = true;
          record.heartbeatMs = Number.isFinite(ready.heartbeatMs) && ready.heartbeatMs > 0
            ? ready.heartbeatMs
            : DEFAULT_HEARTBEAT_MS;
          if (record.readyTimer) {
            clearTimeout(record.readyTimer);
            record.readyTimer = null;
          }
          record.backoffMs = initialBackoffMs;
          return;
        }
        if (type === 'insert') {
          attempt.insertQueue = attempt.insertQueue
            .then(() => processInsert(attempt, dataText))
            .catch((error) => {
              safeDebug('upstream insert processing failed', { origin: record.origin, error: String(error?.message || '') });
            });
        }
      };

      const decoder = new TextDecoder();
      let buffer = '';
      let eventName = '';
      let dataLines = [];

      const processLine = (rawLine) => {
        let line = rawLine;
        if (line.endsWith('\r')) line = line.slice(0, -1);
        if (line === '') {
          if (dataLines.length > 0) {
            const type = eventName || 'message';
            const data = dataLines.join('\n');
            eventName = '';
            dataLines = [];
            try {
              handleEvent(type, data);
            } catch (error) {
              safeDebug('upstream SSE event handler error', { origin: record.origin, error: String(error?.message || '') });
            }
          } else {
            eventName = '';
            dataLines = [];
          }
          return;
        }
        if (line.startsWith(':')) {
          record.lastSeenAt = Date.now();
          return;
        }
        const colon = line.indexOf(':');
        const field = colon === -1 ? line : line.slice(0, colon);
        let value = colon === -1 ? '' : line.slice(colon + 1);
        if (value.startsWith(' ')) value = value.slice(1);
        if (field === 'event') {
          eventName = value;
        } else if (field === 'data') {
          dataLines.push(value);
        }
      };

      reader = response.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.length > 0) {
          record.lastSeenAt = Date.now();
          buffer += decoder.decode(value, { stream: true });
          let newlineIndex = buffer.indexOf('\n');
          while (newlineIndex !== -1) {
            const line = buffer.slice(0, newlineIndex);
            buffer = buffer.slice(newlineIndex + 1);
            processLine(line);
            newlineIndex = buffer.indexOf('\n');
          }
        }
      }
      // EOF: discard incomplete trailing block (spec §7.1).
      decoder.decode();
    } catch (error) {
      if (!controller.signal.aborted) {
        safeDebug('upstream connection error', { origin: record.origin, error: String(error?.message || '') });
      }
    } finally {
      clearTimeout(headerTimer);
      if (reader) {
        try {
          const cancelResult = reader.cancel();
          if (cancelResult && typeof cancelResult.catch === 'function') cancelResult.catch(() => {});
        } catch {
          // Ignore reader cleanup failures.
        }
      }
      if (isCurrent(record, generation)) {
        clearRecordTimers(record);
        record.connecting = false;
        record.connected = false;
        record.sessionId = null;
        if (record.controller === controller) record.controller = null;

        let delayMs;
        if (protocolMismatch) {
          delayMs = jitterDelay(protocolMismatchBackoffMs);
        } else {
          delayMs = jitterDelay(record.backoffMs);
          record.backoffMs = Math.min(maxBackoffMs, record.backoffMs * 2);
        }
        record.retryTimer = setTimeout(() => {
          record.retryTimer = null;
          if (isCurrent(record, generation)) {
            runConnection(record).catch(() => {});
          }
        }, Math.max(0, delayMs));
        record.retryTimer.unref?.();
      }
    }
  }

  function scanAndReconcile() {
    if (!running) return;
    const dir = resolveDiscoveryDir(options.discoveryDir);
    const descriptors = listDescriptors(dir, { selfPid, pidAlive: options.pidAlive });
    const desiredOrigins = new Set(descriptors.map((item) => item.origin));

    for (const record of [...records.values()]) {
      if (!desiredOrigins.has(record.origin)) {
        teardownRecord(record, true).catch(() => {});
      }
    }

    for (const descriptor of descriptors) {
      if (records.has(descriptor.origin)) continue;
      const record = {
        origin: descriptor.origin,
        generation: 0,
        stopped: false,
        connecting: false,
        connected: false,
        sessionId: null,
        token: '',
        controller: null,
        heartbeatMs: DEFAULT_HEARTBEAT_MS,
        lastSeenAt: Date.now(),
        backoffMs: initialBackoffMs,
        retryTimer: null,
        watchdogTimer: null,
        readyTimer: null
      };
      records.set(record.origin, record);
      runConnection(record).catch(() => {});
    }
  }

  function start() {
    if (running) return;
    running = true;
    scanAndReconcile();
    if (rescanIntervalMs > 0) {
      scanTimer = setInterval(() => {
        try {
          scanAndReconcile();
        } catch (error) {
          safeDebug('upstream scan failed', { error: String(error?.message || '') });
        }
      }, rescanIntervalMs);
      scanTimer.unref?.();
    }
  }

  function stop() {
    if (!running && records.size === 0) return Promise.resolve();
    running = false;
    if (scanTimer) {
      clearInterval(scanTimer);
      scanTimer = null;
    }
    for (const controller of [...ackControllers]) {
      try { controller.abort(); } catch { /* ignore */ }
    }
    ackControllers.clear();
    const disconnects = [];
    for (const record of [...records.values()]) {
      disconnects.push(teardownRecord(record, true));
    }
    records.clear();
    return Promise.allSettled(disconnects).then(() => undefined);
  }

  function getStatus() {
    const connectedOrigins = [];
    const connectingOrigins = [];
    let activeConnections = 0;
    for (const record of records.values()) {
      if (record.connected && record.sessionId && record.controller && !record.controller.signal.aborted) {
        connectedOrigins.push(record.origin);
        activeConnections += 1;
      } else {
        connectingOrigins.push(record.origin);
      }
    }
    return {
      running,
      connectedOrigins,
      activeConnections,
      connectingOrigins
    };
  }

  return { start, stop, getStatus };
}
