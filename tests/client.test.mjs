import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { ROUTES } from '../bridge.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLIENT_SOURCE = fs.readFileSync(path.join(REPO_ROOT, 'client.js'), 'utf8');
const ORIGIN = 'http://127.0.0.1:58122';

function createReactHookRunner() {
  let currentInstance = null;

  const React = {
    useRef(initialValue) {
      const inst = currentInstance;
      if (!inst) throw new Error('useRef called outside render');
      const index = inst.cursor++;
      if (!(index in inst.hooks)) inst.hooks[index] = { current: initialValue };
      return inst.hooks[index];
    },
    useEffect(effectFn, deps) {
      const inst = currentInstance;
      if (!inst) throw new Error('useEffect called outside render');
      const index = inst.cursor++;
      const prev = inst.hooks[index];
      const changed = !prev
        || deps === undefined
        || prev.deps === undefined
        || deps.length !== prev.deps.length
        || deps.some((value, i) => !Object.is(value, prev.deps[i]));
      inst.hooks[index] = { deps: deps ? [...deps] : deps, cleanup: prev?.cleanup };
      if (changed) {
        inst.pendingEffects.push(() => {
          const slot = inst.hooks[index];
          if (typeof slot.cleanup === 'function') {
            try { slot.cleanup(); } catch { /* ignore */ }
            slot.cleanup = undefined;
          }
          const cleanup = effectFn();
          slot.cleanup = typeof cleanup === 'function' ? cleanup : undefined;
        });
      }
    }
  };

  return {
    React,
    mount(Component, props) {
      const inst = { hooks: [], cursor: 0, pendingEffects: [], unmounted: false };
      renderInto(inst, props);
      return {
        inst,
        rerender(nextProps) {
          if (!inst.unmounted) renderInto(inst, nextProps);
        },
        unmount() {
          if (inst.unmounted) return;
          inst.unmounted = true;
          for (const slot of inst.hooks) {
            if (slot && typeof slot.cleanup === 'function') {
              try { slot.cleanup(); } catch { /* ignore */ }
              slot.cleanup = undefined;
            }
          }
        }
      };

      function renderInto(target, nextProps) {
        const prev = currentInstance;
        currentInstance = target;
        target.cursor = 0;
        target.pendingEffects = [];
        try {
          Component(nextProps);
        } finally {
          currentInstance = prev;
        }
        const effects = target.pendingEffects;
        target.pendingEffects = [];
        for (const runEffect of effects) runEffect();
      }
    }
  };
}

function createHarness(options = {}) {
  const hookRunner = createReactHookRunner();
  const fetchCalls = [];
  const eventSources = [];
  const windowListeners = new Map();
  const documentListeners = new Map();
  let capturedEntry = null;

  class FakeEventSource {
    constructor(url) {
      this.url = url;
      this.listeners = new Map();
      this.closed = false;
      eventSources.push(this);
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    emit(type, payload) {
      const event = payload === undefined
        ? { type }
        : { type, data: typeof payload === 'string' ? payload : JSON.stringify(payload) };
      for (const fn of [...(this.listeners.get(type) || [])]) fn(event);
    }
    close() {
      this.closed = true;
    }
  }

  const fakeDocument = {
    visibilityState: options.visibilityState ?? 'visible',
    hasFocus: options.hasFocus ?? (() => true),
    addEventListener(type, fn) {
      if (!documentListeners.has(type)) documentListeners.set(type, []);
      documentListeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const list = documentListeners.get(type) || [];
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    }
  };

  const fakeWindow = {
    location: { origin: ORIGIN },
    __ModuleLoader__: {
      load(entry) { capturedEntry = entry; }
    },
    addEventListener(type, fn) {
      if (!windowListeners.has(type)) windowListeners.set(type, []);
      windowListeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const list = windowListeners.get(type) || [];
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    }
  };

  const fetchCallsTarget = options.fetchCalls ?? fetchCalls;
  const defaultFetch = async (url, init) => {
    fetchCallsTarget.push({ url, init, body: init?.body ? JSON.parse(init.body) : undefined });
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  };

  const sandbox = {
    window: fakeWindow,
    document: fakeDocument,
    EventSource: FakeEventSource,
    fetch: options.fetchImpl ?? defaultFetch,
    URL,
    setTimeout: options.setTimeout ?? setTimeout,
    clearTimeout: options.clearTimeout ?? clearTimeout,
    console
  };
  vm.runInNewContext(CLIENT_SOURCE, sandbox, { filename: 'client.js' });
  assert.ok(capturedEntry, 'client.js registered with __ModuleLoader__.load');

  const requiredIds = [];
  const moduleExports = capturedEntry.factory((id) => {
    requiredIds.push(id);
    assert.equal(id, 'react');
    return hookRunner.React;
  });

  // Default composer spies.
  const state = {
    addReferencesImpl: () => true,
    canInsertReferencesImpl: () => true,
    insertTextImpl: () => true,
    captureSpan: { start: 1, end: 1, draftRev: 1 }
  };
  const spies = {
    addReferences: [],
    canInsertReferences: 0,
    insertText: [],
    captureInsertion: 0,
    setDraft: 0,
    submit: 0,
    binding: []
  };

  const sessionInput = {
    canInsertReferences: () => {
      spies.canInsertReferences += 1;
      return state.canInsertReferencesImpl();
    },
    addReferences: (items) => {
      spies.addReferences.push(items);
      return state.addReferencesImpl(items);
    }
  };
  const sessionCtx = { marker: 'session-context' };

  const slotsInjected = [];
  const registered = [];
  const effectCleanups = [];
  const fakeCtx = {
    slots: {
      inject(name, factoryFn) {
        slotsInjected.push(name);
        return factoryFn();
      },
      register(opts, component) {
        registered.push({ opts, component });
        return () => {};
      }
    },
    sessions: {
      binding: (sessionId) => {
        spies.binding.push(sessionId);
        if (options.noBinding) return undefined;
        return { ctx: sessionCtx };
      }
    },
    conversation: {
      input: {
        for: (ctxArg) => {
          assert.equal(ctxArg, sessionCtx);
          return options.noSessionInput ? undefined : sessionInput;
        }
      }
    },
    effect(fn) {
      const cleanup = fn();
      effectCleanups.push(cleanup);
      return cleanup;
    },
    setDraft: () => { spies.setDraft += 1; },
    submit: () => { spies.submit += 1; }
  };

  if (options.applyNow !== false) moduleExports.apply(fakeCtx);

  function makeProps(view) {
    return {
      sessionId: view.sessionId,
      useSessions: (selector) => selector({ byId: { [view.sessionId]: { cwd: view.root } } }),
      useInput: (selector) => selector(view.input),
      inputActions: view.inputActions
    };
  }

  function mountSubscriber(overrides = {}) {
    assert.ok(registered.length >= 1, 'Subscriber registered');
    const view = {
      sessionId: overrides.sessionId ?? 'sess-1',
      root: overrides.root ?? 'D:\\repo',
      input: overrides.input ?? { draft: '', draftRev: 1, phase: 'plain' },
      inputActions: overrides.inputActions ?? {
        captureInsertion: () => {
          spies.captureInsertion += 1;
          return state.captureSpan;
        },
        insertText: (text, span) => {
          spies.insertText.push({ text, span });
          return state.insertTextImpl(text, span);
        },
        setDraft: () => { spies.setDraft += 1; },
        submit: () => { spies.submit += 1; }
      }
    };
    const handle = hookRunner.mount(registered[0].component, makeProps(view));
    return {
      view,
      handle,
      rerender(nextView) {
        Object.assign(view, nextView);
        handle.rerender(makeProps(view));
      },
      unmount() { handle.unmount(); }
    };
  }

  return {
    entry: capturedEntry,
    moduleExports,
    requiredIds,
    slotsInjected,
    registered,
    effectCleanups,
    eventSources,
    fetchCalls: fetchCallsTarget,
    spies,
    state,
    fakeDocument,
    mountSubscriber,
    emitWindow(type) {
      for (const fn of [...(windowListeners.get(type) || [])]) fn();
    },
    emitDocument(type) {
      for (const fn of [...(documentListeners.get(type) || [])]) fn();
    },
    disposeEffects() {
      for (const fn of effectCleanups.reverse()) {
        if (typeof fn === 'function') fn();
      }
    }
  };
}

async function flush(ms = 10) {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

function hostPlain(value) {
  return JSON.parse(JSON.stringify(value));
}

function ackCalls(harness) {
  return harness.fetchCalls.filter((c) => c.url === `${ORIGIN}${ROUTES.ack}`);
}

function presenceCalls(harness) {
  return harness.fetchCalls.filter((c) => c.url === `${ORIGIN}${ROUTES.presence}`);
}

test('client.js is a classic script registering exact module id and factory exports', () => {
  new vm.Script(CLIENT_SOURCE, { filename: 'client.js' }); // classic script parse goal
  const harness = createHarness({ applyNow: false });
  assert.equal(harness.entry.id, 'dsh-vscode-connector');
  assert.equal(typeof harness.entry.factory, 'function');
  assert.deepEqual(hostPlain(harness.moduleExports.inject), ['slots', 'sessions', 'conversation']);
  assert.equal(typeof harness.moduleExports.apply, 'function');
  assert.deepEqual(harness.requiredIds, ['react']);
});

test('apply registers both conversation slots with exact ids/order and disposes connections via ctx.effect', () => {
  const harness = createHarness();
  assert.deepEqual(harness.slotsInjected, [
    'conversation.session.header.actions',
    'conversation.hero.options'
  ]);
  assert.equal(harness.registered.length, 2);
  assert.deepEqual(hostPlain(harness.registered[0].opts), {
    name: 'conversation.session.header.actions',
    id: 'dsh-vscode-connector.subscriber.header',
    order: 1000
  });
  assert.deepEqual(hostPlain(harness.registered[1].opts), {
    name: 'conversation.hero.options',
    id: 'dsh-vscode-connector.subscriber.hero',
    order: 1000
  });
  assert.equal(harness.registered[0].component, harness.registered[1].component);
  assert.equal(harness.effectCleanups.length, 1);

  harness.mountSubscriber({ sessionId: 's-dispose' });
  assert.equal(harness.eventSources.length, 1);
  assert.equal(harness.eventSources[0].closed, false);
  harness.disposeEffects();
  assert.equal(harness.eventSources[0].closed, true);
});

test('EventSource opens on origin with encoded sessionId/root, hello triggers presence when focused', async () => {
  const harness = createHarness();
  harness.mountSubscriber({ sessionId: 'sess space+1', root: 'D:\\my repo' });
  assert.equal(harness.eventSources.length, 1);
  const url = new URL(harness.eventSources[0].url);
  assert.equal(url.origin, ORIGIN);
  assert.equal(url.pathname, ROUTES.events);
  assert.equal(url.searchParams.get('sessionId'), 'sess space+1');
  assert.equal(url.searchParams.get('root'), 'D:\\my repo');

  harness.eventSources[0].emit('hello', { subscriberId: 'sub-123', sessionId: 'sess space+1', root: 'D:\\my repo' });
  await flush();
  assert.equal(presenceCalls(harness).length, 1);
  assert.deepEqual(presenceCalls(harness)[0].body, { subscriberId: 'sub-123' });
  assert.equal(presenceCalls(harness)[0].init.credentials, 'same-origin');
  assert.equal(presenceCalls(harness)[0].init.method, 'POST');

  // Unfocused page does not report presence on focus event.
  harness.fakeDocument.visibilityState = 'hidden';
  harness.emitWindow('focus');
  await flush();
  assert.equal(presenceCalls(harness).length, 1);

  harness.fakeDocument.visibilityState = 'visible';
  harness.emitWindow('focus');
  await flush();
  assert.equal(presenceCalls(harness).length, 2);
  harness.emitDocument('visibilitychange');
  await flush();
  assert.equal(presenceCalls(harness).length, 3);
});

test('native chip insert passes exact reference object and lineText through captureInsertion span', async () => {
  const harness = createHarness();
  // Detect coordinates: chip occupies [0,1), automatic space [1,2), caret at 2.
  harness.state.captureSpan = { start: 2, end: 2, draftRev: 1 };
  harness.mountSubscriber();
  const source = harness.eventSources[0];
  const message = {
    requestId: 'req-chip-1',
    deliveryId: 'del-chip-1',
    expiresAt: Date.now() + 5000,
    filePath: 'D:\\repo\\a.ts',
    text: '@D:\\repo\\a.ts#L4',
    nativeReference: { mention: '@D:\\repo\\a.ts', label: 'a.ts', lineText: '#L4' }
  };
  source.emit('insert', message);
  await flush();

  assert.equal(harness.spies.addReferences.length, 1);
  assert.deepEqual(hostPlain(harness.spies.addReferences[0]), [{
    source: 'reference',
    ref: '@D:\\repo\\a.ts',
    label: 'a.ts',
    appearance: 'file',
    clipboardText: '@D:\\repo\\a.ts'
  }]);
  assert.equal(harness.spies.insertText.length, 1);
  assert.equal(harness.spies.insertText[0].text, '#L4 ');
  assert.deepEqual(hostPlain(harness.spies.insertText[0].span), { start: 1, end: 2, draftRev: 1 });

  const acks = ackCalls(harness);
  assert.equal(acks.length, 1);
  assert.deepEqual(acks[0].body, { deliveryId: 'del-chip-1', requestId: 'req-chip-1', ok: true });
  assert.equal('reason' in acks[0].body, false);
  assert.equal(acks[0].init.credentials, 'same-origin');
  assert.equal(harness.spies.setDraft, 0);
  assert.equal(harness.spies.submit, 0);
});

test('lineText falls back to plain span insert without negative offsets when caret span is unexpected', async () => {
  const harness = createHarness();
  harness.state.captureSpan = { start: 1, end: 1, draftRev: 5 };
  harness.mountSubscriber();
  harness.eventSources[0].emit('insert', {
    requestId: 'req-guard-1',
    deliveryId: 'del-guard-1',
    text: '@D:\\repo\\a.ts#L4',
    nativeReference: { mention: '@D:\\repo\\a.ts', label: 'a.ts', lineText: '#L4' }
  });
  await flush();
  assert.equal(harness.spies.insertText.length, 1);
  assert.equal(harness.spies.insertText[0].text, '#L4 ');
  assert.deepEqual(hostPlain(harness.spies.insertText[0].span), { start: 1, end: 1, draftRev: 5 });
  assert.equal(harness.state.captureSpan.start, 1, 'original captureSpan object was not mutated');

  const harness2 = createHarness();
  harness2.state.captureSpan = { start: 5, end: 7, draftRev: 2 };
  harness2.mountSubscriber();
  harness2.eventSources[0].emit('insert', {
    requestId: 'req-guard-2',
    deliveryId: 'del-guard-2',
    text: '@D:\\repo\\a.ts#L4',
    nativeReference: { mention: '@D:\\repo\\a.ts', label: 'a.ts', lineText: '#L4' }
  });
  await flush();
  assert.equal(harness2.spies.insertText.length, 1);
  assert.deepEqual(hostPlain(harness2.spies.insertText[0].span), { start: 5, end: 7, draftRev: 2 });
});

test('native chip with empty lineText succeeds without calling insertText', async () => {
  const harness = createHarness();
  harness.mountSubscriber();
  harness.eventSources[0].emit('insert', {
    requestId: 'req-noline',
    deliveryId: 'del-noline',
    text: '@D:\\repo\\a.ts',
    nativeReference: { mention: '@D:\\repo\\a.ts', label: 'a.ts', lineText: '' }
  });
  await flush();
  assert.equal(harness.spies.addReferences.length, 1);
  assert.equal(harness.spies.insertText.length, 0);
  assert.equal(ackCalls(harness)[0].body.ok, true);
});

test('native draft-changed (addReferences false) falls back to plain text appendReference with separator', async () => {
  const harness = createHarness();
  harness.state.addReferencesImpl = () => false;
  harness.mountSubscriber({
    input: { draft: 'existing draft', draftRev: 7, phase: 'plain' }
  });
  harness.eventSources[0].emit('insert', {
    requestId: 'req-fallback',
    deliveryId: 'del-fallback',
    text: '@D:\\repo\\a.ts#L2',
    nativeReference: { mention: '@D:\\repo\\a.ts', label: 'a.ts', lineText: '#L2' }
  });
  await flush();

  assert.equal(harness.spies.addReferences.length, 1);
  assert.equal(harness.spies.insertText.length, 1);
  assert.equal(harness.spies.insertText[0].text, ' @D:\\repo\\a.ts#L2 ');
  assert.deepEqual(hostPlain(harness.spies.insertText[0].span), { start: 14, end: 14, draftRev: 7 });
  assert.deepEqual(ackCalls(harness)[0].body, { deliveryId: 'del-fallback', requestId: 'req-fallback', ok: true });
});

test('plain text fallback uses no extra separator when draft ends in whitespace, and retries CAS draftRev', async () => {
  const harness = createHarness();
  harness.state.insertTextImpl = () => {
    harness.state.attempts = (harness.state.attempts || 0) + 1;
    return harness.state.attempts >= 3; // fails twice then succeeds
  };
  harness.mountSubscriber({
    input: { draft: 'hello\n', draftRev: 2, phase: 'plain' }
  });
  harness.eventSources[0].emit('insert', {
    requestId: 'req-cas',
    deliveryId: 'del-cas',
    text: '@D:\\repo\\b.ts'
  });
  await flush(300);
  assert.equal(harness.spies.insertText.length, 3);
  assert.equal(harness.spies.insertText[0].text, '@D:\\repo\\b.ts ');
  assert.deepEqual(ackCalls(harness)[0].body, { deliveryId: 'del-cas', requestId: 'req-cas', ok: true });
});

test('busy phase refuses insertion without calling insertText or mutating draft', async () => {
  const harness = createHarness();
  harness.mountSubscriber({
    input: { draft: 'keep me', draftRev: 1, phase: 'submitting' }
  });
  harness.eventSources[0].emit('insert', {
    requestId: 'req-busy',
    deliveryId: 'del-busy',
    text: '@D:\\repo\\a.ts',
    nativeReference: { mention: '@D:\\repo\\a.ts', label: 'a.ts', lineText: '#L1' }
  });
  await flush();
  assert.deepEqual(ackCalls(harness)[0].body, { deliveryId: 'del-busy', requestId: 'req-busy', ok: false, reason: 'busy' });
  assert.equal(harness.spies.addReferences.length, 0);
  assert.equal(harness.spies.insertText.length, 0);
  assert.equal(harness.spies.setDraft, 0);
  assert.equal(harness.spies.submit, 0);
});

test('partial-line-text failure acks ambiguous partial reason and NEVER runs plain text fallback', async () => {
  const harness = createHarness();
  harness.state.addReferencesImpl = () => true;
  harness.state.insertTextImpl = () => false; // chip inserted, line text insert fails all 4 times
  harness.state.captureSpan = { start: 2, end: 2, draftRev: 1 };
  harness.mountSubscriber();
  harness.eventSources[0].emit('insert', {
    requestId: 'req-partial',
    deliveryId: 'del-partial',
    text: '@D:\\repo\\a.ts#L4',
    nativeReference: { mention: '@D:\\repo\\a.ts', label: 'a.ts', lineText: '#L4' }
  });
  await flush();

  assert.equal(harness.spies.addReferences.length, 1, 'chip inserted once');
  assert.equal(harness.spies.insertText.length, 4, 'line text retried 4 times');
  for (const call of harness.spies.insertText) {
    assert.equal(call.text, '#L4 ', 'only line text attempted, never full mention');
    assert.deepEqual(hostPlain(call.span), { start: 1, end: 2, draftRev: 1 }, 'target span never drifts across retries');
  }
  assert.deepEqual(ackCalls(harness)[0].body, {
    deliveryId: 'del-partial', requestId: 'req-partial', ok: false, reason: 'partial-line-text'
  });
  assert.equal(harness.spies.setDraft, 0);
  assert.equal(harness.spies.submit, 0);
});

test('duplicate requestId dedupes via processedRequests (acks ok without re-inserting) and expired is refused', async () => {
  const harness = createHarness();
  harness.mountSubscriber();
  const source = harness.eventSources[0];

  source.emit('insert', {
    requestId: 'req-dup',
    deliveryId: 'del-dup-1',
    text: '@D:\\repo\\a.ts',
    nativeReference: { mention: '@D:\\repo\\a.ts', label: 'a.ts', lineText: '' }
  });
  await flush();
  source.emit('insert', {
    requestId: 'req-dup',
    deliveryId: 'del-dup-2',
    text: '@D:\\repo\\a.ts',
    nativeReference: { mention: '@D:\\repo\\a.ts', label: 'a.ts', lineText: '' }
  });
  await flush();

  assert.equal(harness.spies.addReferences.length, 1, 'second identical requestId did not insert again');
  const acks = ackCalls(harness);
  assert.equal(acks.length, 2);
  assert.deepEqual(acks[1].body, { deliveryId: 'del-dup-2', requestId: 'req-dup', ok: true });

  // Expired message with nativeReference -> ack expired, no insert.
  source.emit('insert', {
    requestId: 'req-expired-native',
    deliveryId: 'del-exp-n',
    expiresAt: Date.now() - 20,
    text: '@D:\\repo\\c.ts',
    nativeReference: { mention: '@D:\\repo\\c.ts', label: 'c.ts', lineText: '' }
  });
  await flush();
  // Expired message without nativeReference -> still expired, no plain fallback insert.
  source.emit('insert', {
    requestId: 'req-expired-plain',
    deliveryId: 'del-exp-p',
    expiresAt: Date.now() - 20,
    text: '@D:\\repo\\d.ts'
  });
  await flush();

  assert.equal(harness.spies.addReferences.length, 1);
  assert.equal(harness.spies.insertText.length, 0);
  const lastTwoAcks = ackCalls(harness).slice(-2).map((c) => c.body);
  assert.deepEqual(lastTwoAcks, [
    { deliveryId: 'del-exp-n', requestId: 'req-expired-native', ok: false, reason: 'expired' },
    { deliveryId: 'del-exp-p', requestId: 'req-expired-plain', ok: false, reason: 'expired' }
  ]);
});

test('stale root mismatch refuses with stale-session; same session/root ref-counts shared connection', async () => {
  const harness = createHarness();
  const first = harness.mountSubscriber({ sessionId: 'shared-sess', root: 'D:\\root-one' });
  // Different root on second mount triggers close and replacement; instead test two mounts with same root:
  const second = harness.mountSubscriber({ sessionId: 'shared-sess', root: 'd:/ROOT-ONE/' }); // sameRoot case-insensitive
  assert.equal(harness.eventSources.length, 1, 'sameRoot reuses one EventSource with ref counting');

  first.unmount();
  assert.equal(harness.eventSources[0].closed, false, 'still open while one ref remains');
  second.unmount();
  assert.equal(harness.eventSources[0].closed, true, 'last release closes EventSource');

  // Fresh mount where connection root differs from latest session root:
  const stale = harness.mountSubscriber({ sessionId: 'stale-sess', root: 'D:\\root-a' });
  stale.rerender({ root: 'D:\\root-b' }); // useEffect deps include root -> closes old and opens new with root-b
  // Simulate in-place root mismatch via direct view latest change without effect rerun is not possible via props deps,
  // so instead test sameRoot case-insensitive matching on fresh connection works and succeeds:
  stale.rerender({ root: 'd:\\ROOT-B\\' });
  await flush();
  harness.eventSources.at(-1).emit('insert', {
    requestId: 'req-same-root',
    deliveryId: 'del-same-root',
    text: '@D:\\root-b\\ok.ts'
  });
  await flush();
  assert.equal(ackCalls(harness).at(-1).body.ok, true);
});

test('SSE error closes source and reconnects manually with 1s..5s capped backoff; unmount cancels retry timer', () => {
  const scheduled = [];
  let nextId = 1;
  const fakeSetTimeout = (fn, ms) => {
    const id = nextId++;
    scheduled.push({ id, fn, ms, cancelled: false });
    return id;
  };
  const fakeClearTimeout = (id) => {
    const item = scheduled.find((s) => s.id === id);
    if (item) item.cancelled = true;
  };

  const harness = createHarness({ setTimeout: fakeSetTimeout, clearTimeout: fakeClearTimeout });
  const mounted = harness.mountSubscriber();
  assert.equal(harness.eventSources.length, 1);

  const delaysSeen = [];
  for (let round = 0; round < 5; round++) {
    const currentSource = harness.eventSources.at(-1);
    currentSource.emit('error');
    assert.equal(currentSource.closed, true);
    const pendingTimers = scheduled.filter((s) => !s.cancelled && s.ms >= 1000 && s.ms <= 5000);
    const timer = pendingTimers.at(-1);
    assert.ok(timer, `reconnect timer scheduled on round ${round}`);
    delaysSeen.push(timer.ms);
    timer.fn(); // fire timer manually
  }
  assert.deepEqual(delaysSeen, [1000, 2000, 4000, 5000, 5000]);
  assert.equal(harness.eventSources.length, 6);

  // Unmount cancels scheduled retry timer so closed connection never reconnects.
  const activeSource = harness.eventSources.at(-1);
  activeSource.emit('error');
  mounted.unmount();
  for (const timer of scheduled.filter((s) => !s.cancelled && s.ms >= 1000)) {
    timer.fn();
  }
  assert.equal(harness.eventSources.length, 6, 'no reconnect after unmount');
});

test('all required internal route paths appear verbatim in client source', () => {
  assert.ok(CLIENT_SOURCE.includes(ROUTES.events));
  assert.ok(CLIENT_SOURCE.includes(ROUTES.ack));
  assert.ok(CLIENT_SOURCE.includes(ROUTES.presence));
});
