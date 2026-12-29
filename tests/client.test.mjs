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
  const fetchImpl = options.fetchImpl
    ? async (url, init) => {
        fetchCallsTarget.push({ url, init, body: init?.body ? JSON.parse(init.body) : undefined });
        return options.fetchImpl(url, init);
      }
    : defaultFetch;

  const sandbox = {
    window: fakeWindow,
    document: fakeDocument,
    EventSource: FakeEventSource,
    fetch: fetchImpl,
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

  // Default composer spies (plain inputActions only — no chip or sessionInput mocks).
  const state = {
    insertTextImpl: () => true,
    captureSpan: { start: 0, end: 0, draftRev: 1 },
    captureImpl: null
  };
  const spies = {
    insertText: [],
    captureInsertion: 0,
    setDraft: 0,
    submit: 0
  };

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
      useSessions: (selector) => selector({
        byId: {
          [view.sessionId]: {
            ...(view.omitSummaryCwd ? {} : { cwd: view.root }),
            retainedBy: { mainView: view.mainView ? 1 : 0 }
          }
        }
      }),
      useInput: (selector) => selector(view.input),
      inputActions: view.inputActions
    };
  }

  function mountSubscriber(overrides = {}) {
    assert.ok(registered.length >= 1, 'Subscriber registered');
    const view = {
      sessionId: overrides.sessionId ?? 'sess-1',
      root: Object.hasOwn(overrides, 'root') ? overrides.root : 'D:\\repo',
      omitSummaryCwd: overrides.omitSummaryCwd ?? false,
      mainView: overrides.mainView ?? false,
      input: overrides.input ?? { draft: '', draftRev: 1, phase: 'plain' },
      inputActions: overrides.inputActions ?? {
        captureInsertion: () => {
          spies.captureInsertion += 1;
          return state.captureImpl ? state.captureImpl() : { ...state.captureSpan };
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
  assert.equal(harness.entry.id, '@caorenmei/dsh-vscode-connector');
  assert.equal(typeof harness.entry.factory, 'function');
  assert.deepEqual(hostPlain(harness.moduleExports.inject), ['slots', 'sessions']);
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

test('plain OpenCode string insert supports bare, single-line, multi-line, and spaced strings via insertText only', async () => {
  const cases = [
    '@src/a.ts',
    '@src/a.ts#L12',
    '@src/a.ts#L12-30',
    '@my file.ts#L3-4'
  ];
  for (const [index, reference] of cases.entries()) {
    const harness = createHarness();
    harness.mountSubscriber();
    harness.eventSources[0].emit('insert', {
      requestId: `req-plain-${index}`,
      deliveryId: `del-plain-${index}`,
      expiresAt: Date.now() + 5000,
      filePath: 'D:\\repo\\src\\a.ts',
      text: reference,
      opencodeText: '@different-field-should-not-be-read-by-client.ts'
    });
    await flush();

    assert.equal(harness.spies.insertText.length, 1, reference);
    assert.equal(harness.spies.insertText[0].text, `${reference} `, reference);
    assert.deepEqual(hostPlain(harness.spies.insertText[0].span), { start: 0, end: 0, draftRev: 1 });
    assert.equal(harness.spies.captureInsertion, 1, 'captures live insertion span once');
    assert.equal(harness.spies.setDraft, 0);
    assert.equal(harness.spies.submit, 0);

    const acks = ackCalls(harness);
    assert.equal(acks.length, 1);
    assert.deepEqual(acks[0].body, {
      deliveryId: `del-plain-${index}`,
      requestId: `req-plain-${index}`,
      ok: true
    });
    assert.equal('reason' in acks[0].body, false);
    assert.equal(acks[0].init.credentials, 'same-origin');
  }
});

test('insert uses captureInsertion detect span and live draftRev instead of draft.length or React snapshot', async () => {
  const harness = createHarness();
  harness.mountSubscriber({
    input: { draft: 'x'.repeat(200), draftRev: 2, phase: 'plain' },
    inputActions: {
      captureInsertion: () => {
        harness.spies.captureInsertion += 1;
        return { start: 4, end: 4, draftRev: 9 };
      },
      insertText: (text, span) => {
        harness.spies.insertText.push({ text, span });
        return span.draftRev === 9 && span.end <= 10; // live shell rev 9, detectLength 10
      }
    }
  });
  harness.eventSources[0].emit('insert', {
    requestId: 'req-coords',
    deliveryId: 'del-coords',
    text: '@src/a.ts#L2'
  });
  await flush();

  assert.equal(harness.spies.insertText.length, 1);
  assert.equal(harness.spies.insertText[0].text, '@src/a.ts#L2 ', 'no leading space even when span.start > 0; one trailing space');
  assert.deepEqual(hostPlain(harness.spies.insertText[0].span), { start: 4, end: 4, draftRev: 9 });
  assert.deepEqual(ackCalls(harness)[0].body, { deliveryId: 'del-coords', requestId: 'req-coords', ok: true });
});

test('insert never adds a leading space (span.start 0 or > 0) and retries with fresh captureInsertion spans', async () => {
  const harness = createHarness();
  const revs = [2, 3, 4];
  let capIndex = 0;
  harness.state.captureImpl = () => {
    const rev = revs[Math.min(capIndex++, revs.length - 1)];
    return { start: 0, end: 0, draftRev: rev };
  };
  harness.state.insertTextImpl = () => {
    harness.state.attempts = (harness.state.attempts || 0) + 1;
    const last = harness.spies.insertText.at(-1);
    return harness.state.attempts >= 3 && last.span.draftRev === 4;
  };
  harness.mountSubscriber({
    input: { draft: 'hello\n', draftRev: 2, phase: 'plain' }
  });
  harness.eventSources[0].emit('insert', {
    requestId: 'req-cas',
    deliveryId: 'del-cas',
    text: '@src/b.ts'
  });
  await flush(300);
  assert.equal(harness.spies.insertText.length, 3);
  assert.equal(harness.spies.captureInsertion, 3, 'captureInsertion called fresh on each attempt');
  assert.equal(harness.spies.insertText[0].text, '@src/b.ts ');
  assert.deepEqual(harness.spies.insertText.map((c) => c.span.draftRev), [2, 3, 4]);
  assert.deepEqual(ackCalls(harness)[0].body, { deliveryId: 'del-cas', requestId: 'req-cas', ok: true });
});

test('claimed phase inserts plain string; adjudicating/submitting/sending refuse with busy and zero writes', async () => {
  for (const phase of ['adjudicating', 'submitting', 'sending']) {
    const harness = createHarness();
    harness.mountSubscriber({
      input: { draft: 'keep me', draftRev: 1, phase }
    });
    harness.eventSources[0].emit('insert', {
      requestId: `req-busy-${phase}`,
      deliveryId: `del-busy-${phase}`,
      text: '@src/a.ts'
    });
    await flush();
    assert.deepEqual(ackCalls(harness)[0].body, {
      deliveryId: `del-busy-${phase}`, requestId: `req-busy-${phase}`, ok: false, reason: 'busy'
    }, phase);
    assert.equal(harness.spies.insertText.length, 0, phase);
    assert.equal(harness.spies.captureInsertion, 0, phase);
    assert.equal(harness.spies.setDraft, 0);
    assert.equal(harness.spies.submit, 0);
  }

  const claimed = createHarness();
  claimed.mountSubscriber({
    input: { draft: '/goal ', draftRev: 3, phase: 'claimed' }
  });
  claimed.eventSources[0].emit('insert', {
    requestId: 'req-claimed',
    deliveryId: 'del-claimed',
    text: '@src/task.md#L3'
  });
  await flush();
  assert.equal(claimed.spies.insertText.length, 1);
  assert.deepEqual(ackCalls(claimed)[0].body, {
    deliveryId: 'del-claimed', requestId: 'req-claimed', ok: true
  });
});

test('insertText exception is acked as client-error (not draft-changed) without retry loops', async () => {
  const harness = createHarness();
  harness.state.insertTextImpl = () => { throw new Error('boom during write'); };
  harness.mountSubscriber();
  harness.eventSources[0].emit('insert', {
    requestId: 'req-throw',
    deliveryId: 'del-throw',
    text: '@src/a.ts'
  });
  const deadline = Date.now() + 1000;
  while (ackCalls(harness).length === 0 && Date.now() < deadline) {
    await flush(10);
  }
  assert.equal(harness.spies.insertText.length, 1, 'thrown insertText never retried as non-ambiguous');
  assert.deepEqual(ackCalls(harness)[0].body, {
    deliveryId: 'del-throw', requestId: 'req-throw', ok: false, reason: 'client-error'
  });
});

test('exhausted draft-changed retries ack draft-changed after 8 fresh captureInsertion calls', async () => {
  const harness = createHarness();
  harness.state.insertTextImpl = () => false;
  harness.state.captureSpan = { start: 5, end: 5, draftRev: 3 };
  harness.mountSubscriber({
    input: { draft: 'hello', draftRev: 3, phase: 'plain' }
  });
  harness.eventSources[0].emit('insert', {
    requestId: 'req-cas-fail',
    deliveryId: 'del-cas-fail',
    text: '@src/a.ts#L4'
  });
  const deadline = Date.now() + 2000;
  while (ackCalls(harness).length === 0 && Date.now() < deadline) {
    await flush(20);
  }

  assert.equal(ackCalls(harness).length, 1);
  assert.equal(harness.spies.insertText.length, 8, 'draft insert retried 8 times');
  assert.equal(harness.spies.captureInsertion, 8);
  for (const call of harness.spies.insertText) {
    assert.equal(call.text, '@src/a.ts#L4 ');
    assert.equal(call.text.startsWith(' '), false);
    assert.equal(call.text.endsWith(' '), true);
    assert.deepEqual(hostPlain(call.span), { start: 5, end: 5, draftRev: 3 });
  }
  assert.deepEqual(ackCalls(harness)[0].body, {
    deliveryId: 'del-cas-fail', requestId: 'req-cas-fail', ok: false, reason: 'draft-changed'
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
    text: '@src/a.ts'
  });
  await flush();
  source.emit('insert', {
    requestId: 'req-dup',
    deliveryId: 'del-dup-2',
    text: '@src/a.ts'
  });
  await flush();

  assert.equal(harness.spies.insertText.length, 1, 'second identical requestId did not insert again');
  const acks = ackCalls(harness);
  assert.equal(acks.length, 2);
  assert.deepEqual(acks[1].body, { deliveryId: 'del-dup-2', requestId: 'req-dup', ok: true });

  source.emit('insert', {
    requestId: 'req-expired-1',
    deliveryId: 'del-exp-1',
    expiresAt: Date.now() - 20,
    text: '@src/c.ts'
  });
  await flush();
  source.emit('insert', {
    requestId: 'req-expired-2',
    deliveryId: 'del-exp-2',
    expiresAt: Date.now() - 20,
    text: '@src/d.ts'
  });
  await flush();

  assert.equal(harness.spies.insertText.length, 1, 'expired messages never inserted');
  const lastTwoAcks = ackCalls(harness).slice(-2).map((c) => c.body);
  assert.deepEqual(lastTwoAcks, [
    { deliveryId: 'del-exp-1', requestId: 'req-expired-1', ok: false, reason: 'expired' },
    { deliveryId: 'del-exp-2', requestId: 'req-expired-2', ok: false, reason: 'expired' }
  ]);
});

test('session without summary cwd (empty root) still subscribes and inserts; root changes never reconnect or stale-session', async () => {
  const harness = createHarness();
  const mounted = harness.mountSubscriber({ sessionId: 'no-cwd-sess', omitSummaryCwd: true, root: '' });
  assert.equal(harness.eventSources.length, 1, 'EventSource created despite missing summary cwd');
  const url = new URL(harness.eventSources[0].url);
  assert.equal(url.searchParams.get('sessionId'), 'no-cwd-sess');
  assert.equal(url.searchParams.get('root'), '');
  harness.eventSources[0].emit('hello', { subscriberId: 'sub-no-cwd' });
  await flush();

  harness.eventSources[0].emit('insert', { requestId: 'req-nocwd-1', deliveryId: 'del-nocwd-1', text: '@a.ts#L1' });
  await flush();
  assert.deepEqual(ackCalls(harness).at(-1).body, { deliveryId: 'del-nocwd-1', requestId: 'req-nocwd-1', ok: true });

  mounted.rerender({ root: 'D:\\new-worktree' });
  assert.equal(harness.eventSources.length, 1, 'no reconnect on root change');
  assert.equal(harness.eventSources[0].closed, false);
  harness.eventSources[0].emit('insert', { requestId: 'req-nocwd-2', deliveryId: 'del-nocwd-2', text: '@b.ts#L2' });
  await flush();
  assert.deepEqual(ackCalls(harness).at(-1).body, { deliveryId: 'del-nocwd-2', requestId: 'req-nocwd-2', ok: true });
});

test('same session viewers share one EventSource with ref counting; unmounted viewer is never used', async () => {
  const harness = createHarness();
  const callsFirst = [];
  const callsSecond = [];
  const makeActions = (sink) => ({
    captureInsertion: () => ({ start: 0, end: 0, draftRev: 1 }),
    insertText: (text, span) => { sink.push({ text, span }); return true; }
  });
  const first = harness.mountSubscriber({ sessionId: 'shared-sess', root: 'D:\\root-one', inputActions: makeActions(callsFirst) });
  const second = harness.mountSubscriber({ sessionId: 'shared-sess', root: 'D:\\root-two', inputActions: makeActions(callsSecond) });
  assert.equal(harness.eventSources.length, 1, 'same sessionId shares one EventSource even with differing root hints');

  first.unmount();
  assert.equal(harness.eventSources[0].closed, false, 'still open while one ref remains');
  harness.eventSources[0].emit('insert', { requestId: 'req-v1', deliveryId: 'del-v1', text: '@src/a.ts' });
  await flush();
  assert.equal(callsFirst.length, 0, 'unmounted viewer inputActions never used');
  assert.equal(callsSecond.length, 1, 'remaining live viewer inputActions used');
  assert.deepEqual(ackCalls(harness).at(-1).body, { deliveryId: 'del-v1', requestId: 'req-v1', ok: true });

  second.unmount();
  assert.equal(harness.eventSources[0].closed, true, 'last release closes EventSource');
});

test('presence tracks main-view session across switch/focus without reconnect, and serializes in-flight POSTs', async () => {
  const deferreds = [];
  const harness = createHarness({
    fetchImpl: (url) => {
      if (!String(url).endsWith(ROUTES.presence)) return Promise.resolve({ ok: true, status: 200 });
      return new Promise((resolve) => {
        deferreds.push({ resolve });
      });
    }
  });
  async function drainPresence() {
    for (let round = 0; round < 6; round++) {
      const batch = deferreds.splice(0);
      for (const d of batch) d.resolve({ ok: true, status: 200 });
      await flush(5);
      if (deferreds.length === 0) break;
    }
  }

  const a = harness.mountSubscriber({ sessionId: 'sess-a', mainView: false });
  const b = harness.mountSubscriber({ sessionId: 'sess-b', mainView: true });
  harness.eventSources[0].emit('hello', { subscriberId: 'sub-a' });
  harness.eventSources[1].emit('hello', { subscriberId: 'sub-b' });
  await flush();
  assert.ok(presenceCalls(harness).length >= 2, 'hello starts presence reports');
  await drainPresence();
  assert.equal(deferreds.length, 0, 'all initial presence requests settled');

  // Window focus while B is main-view: reports ONLY B's subscriberId (not A's).
  const beforeFocus = presenceCalls(harness).length;
  harness.emitWindow('focus');
  await flush();
  assert.deepEqual(presenceCalls(harness).slice(beforeFocus).map((c) => c.body.subscriberId), ['sub-b']);
  await drainPresence();

  // Switch main view to A (both connections already open, no window focus change).
  const beforeSwitch = presenceCalls(harness).length;
  b.rerender({ mainView: false });
  a.rerender({ mainView: true });
  await flush();
  assert.ok(
    presenceCalls(harness).slice(beforeSwitch).some((c) => c.body.subscriberId === 'sub-a'),
    'mainView switch reports existing connection A'
  );
  assert.equal(harness.eventSources.length, 2, 'session focus switch does not reconnect EventSource');
  await drainPresence();

  const afterSwitchBase = presenceCalls(harness).length;
  harness.emitWindow('focus');
  await flush();
  assert.deepEqual(presenceCalls(harness).slice(afterSwitchBase).map((c) => c.body.subscriberId), ['sub-a']);
  await drainPresence();

  // In-flight serialization: force three focus events quickly -> 1 in-flight + 1 trailing merged POST.
  const baseCount = presenceCalls(harness).length;
  harness.emitWindow('focus');
  harness.emitWindow('focus');
  harness.emitWindow('focus');
  await flush(5);
  assert.equal(presenceCalls(harness).length - baseCount, 1, 'while first POST in flight no concurrent second POST sent');
  assert.equal(deferreds.length, 1);
  await drainPresence();
  assert.equal(presenceCalls(harness).length - baseCount, 2, 'exactly one trailing report after completion');
  assert.equal(deferreds.length, 0, 'trailing flag consumed, no extra posts');
});

test('page interaction events report main-view presence and disposeEffects removes listeners', async () => {
  const harness = createHarness();
  harness.mountSubscriber({ sessionId: 'sess-interact', mainView: true });
  harness.eventSources[0].emit('hello', { subscriberId: 'sub-interact' });
  await flush();
  const base = presenceCalls(harness).length;

  // focusin reports immediately (new lastActivePresenceAt not yet throttled since mount time > 200ms? force check below)
  await flush(210); // exceed 200ms interaction throttle window
  harness.emitDocument('focusin');
  await flush();
  assert.equal(presenceCalls(harness).length - base, 1);
  assert.deepEqual(presenceCalls(harness).at(-1).body, { subscriberId: 'sub-interact' });

  // Immediate pointerdown within 200ms is throttled away.
  harness.emitDocument('pointerdown');
  await flush();
  assert.equal(presenceCalls(harness).length - base, 1, 'interaction presence throttled at 200ms');

  harness.disposeEffects();
  harness.emitWindow('focus');
  harness.emitDocument('focusin');
  await flush();
  assert.equal(presenceCalls(harness).length - base, 1, 'no presence after effect disposal');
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
