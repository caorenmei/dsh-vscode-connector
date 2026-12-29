window.__ModuleLoader__.load({
  id: '@caorenmei/dsh-vscode-connector',
  factory(require) {
    const React = require('react');
    const MODULE_ID = '@caorenmei/dsh-vscode-connector';
    const EVENT_PATH = '/dsh-vscode-connector/events';
    const ACK_PATH = '/dsh-vscode-connector/ack';
    const PRESENCE_PATH = '/dsh-vscode-connector/presence';
    const MAX_PROCESSED = 300;
    const PRESENCE_THROTTLE_MS = 200;
    const connections = new Map();
    const processedRequests = new Set();
    let lastActivePresenceAt = 0;

    function delay(ms) {
      return new Promise((resolve) => setTimeout(resolve, ms));
    }

    function rememberRequest(requestId) {
      processedRequests.add(requestId);
      while (processedRequests.size > MAX_PROCESSED) {
        const oldest = processedRequests.values().next().value;
        if (typeof oldest !== 'string') break;
        processedRequests.delete(oldest);
      }
    }

    function endpoint(resourcePath) {
      return new URL(resourcePath, window.location.origin).toString();
    }

    function pageIsFocused() {
      return typeof document !== 'undefined'
        && document.visibilityState === 'visible'
        && (typeof document.hasFocus !== 'function' || document.hasFocus());
    }

    function frozenPhase(phase) {
      return phase === 'adjudicating' || phase === 'submitting' || phase === 'sending';
    }

    function isExpired(message) {
      return typeof message.expiresAt === 'number' && Date.now() >= message.expiresAt;
    }

    async function reportPresence(connection) {
      if (connection.closed || !connection.subscriberId || !pageIsFocused()) return;
      if (connection.presenceInFlight) {
        connection.presencePending = true;
        return;
      }
      connection.presenceInFlight = true;
      try {
        await fetch(endpoint(PRESENCE_PATH), {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ subscriberId: connection.subscriberId })
        });
      } catch {
        // The Host simply keeps the previous focus ordering until the next report.
      } finally {
        connection.presenceInFlight = false;
        if (connection.presencePending) {
          connection.presencePending = false;
          void reportPresence(connection);
        }
      }
    }

    function connectionHasMainViewer(connection) {
      for (const viewer of connection.viewers) {
        if (viewer.isMain) return true;
      }
      return false;
    }

    function presenceTargets() {
      const all = [];
      const main = [];
      for (const connection of connections.values()) {
        if (connection.closed) continue;
        all.push(connection);
        if (connectionHasMainViewer(connection)) main.push(connection);
      }
      return main.length > 0 ? main : all;
    }

    function reportActivePresence(force) {
      if (!pageIsFocused()) return;
      const now = Date.now();
      if (!force && now - lastActivePresenceAt < PRESENCE_THROTTLE_MS) return;
      lastActivePresenceAt = now;
      for (const connection of presenceTargets()) {
        void reportPresence(connection);
      }
    }

    async function acknowledge(message, ok, reason) {
      try {
        await fetch(endpoint(ACK_PATH), {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            deliveryId: message.deliveryId,
            requestId: message.requestId,
            ok,
            ...(reason ? { reason } : {})
          })
        });
      } catch {
        // The Host will time out the delivery. The reference was never inserted twice.
      }
    }

    function activeViewerFor(connection) {
      for (const viewer of connection.viewers) {
        if (viewer.sessionId !== connection.sessionId) continue;
        const actions = viewer.inputActions;
        if (actions
          && typeof actions.captureInsertion === 'function'
          && typeof actions.insertText === 'function') {
          return viewer;
        }
      }
      return undefined;
    }

    function validSpan(span) {
      return Boolean(span)
        && Number.isInteger(span.start)
        && Number.isInteger(span.end)
        && Number.isInteger(span.draftRev)
        && span.start >= 0
        && span.start <= span.end;
    }

    async function appendReference(connection, text) {
      let lastReason = 'no-input';
      for (let attempt = 0; attempt < 8; attempt++) {
        if (connection.closed) return { ok: false, reason: 'stale-session' };
        const viewer = activeViewerFor(connection);
        if (!viewer) {
          lastReason = 'no-input';
          await delay(20);
          continue;
        }
        if (frozenPhase(viewer.input && viewer.input.phase)) {
          return { ok: false, reason: 'busy' };
        }
        const inputActions = viewer.inputActions;
        let span;
        try {
          span = inputActions.captureInsertion();
        } catch {
          span = undefined;
        }
        if (!validSpan(span)) {
          lastReason = 'draft-changed';
          await delay(20 + attempt * 15);
          continue;
        }
        // captureInsertion returns live detect-coordinate offsets and live draftRev.
        // Never derive offsets from input.draft (which expands reference text).
        const targetSpan = { start: span.start, end: span.end, draftRev: span.draftRev };
        // insertText itself guards live phase and draftRev; let exceptions reach
        // the queue's ambiguous client-error handler instead of acking draft-changed.
        // Never add a leading space: always write the reference verbatim plus one trailing space.
        if (inputActions.insertText(text + ' ', targetSpan)) {
          return { ok: true };
        }
        lastReason = 'draft-changed';
        await delay(20 + attempt * 15);
      }
      return { ok: false, reason: lastReason };
    }

    async function handleInsert(connection, message) {
      if (connection.closed) return;
      if (processedRequests.has(message.requestId)) {
        await acknowledge(message, true);
        return;
      }
      if (isExpired(message)) {
        await acknowledge(message, false, 'expired');
        return;
      }
      const outcome = await appendReference(connection, message.text);
      if (!outcome.ok) {
        await acknowledge(message, false, outcome.reason);
        return;
      }
      rememberRequest(message.requestId);
      await acknowledge(message, true);
    }

    function closeConnection(connection) {
      if (connection.closed) return;
      connection.closed = true;
      clearTimeout(connection.retryTimer);
      connection.retryTimer = undefined;
      connection.presencePending = false;
      if (connection.source) connection.source.close();
      connection.source = null;
      connection.viewers.clear();
      connection.queue = Promise.resolve();
      if (connections.get(connection.sessionId) === connection) {
        connections.delete(connection.sessionId);
      }
    }

    function openConnection(connection) {
      if (typeof EventSource !== 'function') return;
      const url = new URL(endpoint(EVENT_PATH));
      url.searchParams.set('sessionId', connection.sessionId);
      url.searchParams.set('root', connection.root || '');
      const connect = () => {
        if (connection.closed) return;
        connection.subscriberId = '';
        const source = new EventSource(url.toString());
        connection.source = source;
        source.addEventListener('open', () => {
          connection.retryDelay = 1000;
        });
        source.addEventListener('hello', (event) => {
          try {
            const hello = JSON.parse(event.data);
            if (hello && typeof hello.subscriberId === 'string') {
              connection.subscriberId = hello.subscriberId;
              void reportPresence(connection);
            }
          } catch {
            // Ignore a malformed greeting; the Host will still describe known subscriptions.
          }
        });
        source.addEventListener('insert', (event) => {
          let message;
          try {
            message = JSON.parse(event.data);
          } catch {
            return;
          }
          if (!message
            || typeof message.requestId !== 'string'
            || typeof message.deliveryId !== 'string'
            || typeof message.text !== 'string'
            || message.text.length === 0) {
            return;
          }
          // Serialize edits per composer so two quick shortcuts use successive revisions.
          connection.queue = connection.queue
            .then(() => handleInsert(connection, message))
            .catch(() => acknowledge(message, false, 'client-error'));
        });
        source.addEventListener('error', () => {
          if (connection.closed || connection.source !== source) return;
          // Native EventSource gives up permanently after a non-event-stream
          // response (for example while the Host plugin reloads), so own the
          // retry and reopen against the route once it returns.
          source.close();
          connection.source = null;
          const wait = connection.retryDelay;
          connection.retryDelay = Math.min(wait * 2, 5000);
          connection.retryTimer = setTimeout(connect, wait);
        });
      };
      connect();
    }

    function acquireConnection(sessionId, root) {
      const existing = connections.get(sessionId);
      if (existing && !existing.closed) {
        existing.refs += 1;
        existing.root = typeof root === 'string' ? root : '';
        return existing;
      }
      const connection = {
        sessionId,
        root: typeof root === 'string' ? root : '',
        refs: 1,
        closed: false,
        source: null,
        retryTimer: undefined,
        retryDelay: 1000,
        subscriberId: '',
        presenceInFlight: false,
        presencePending: false,
        viewers: new Set(),
        queue: Promise.resolve()
      };
      connections.set(sessionId, connection);
      openConnection(connection);
      return connection;
    }

    function releaseConnection(connection) {
      if (connection.closed) return;
      connection.refs -= 1;
      if (connection.refs <= 0) closeConnection(connection);
    }

    function closeAllConnections() {
      for (const connection of [...connections.values()]) closeConnection(connection);
    }

    function createSubscriber() {
      return function VSCodeConnectorSubscriber(props) {
        const sessionId = props.sessionId;
        const useInput = props.useInput;
        const useSessions = props.useSessions;
        const inputActions = props.inputActions;
        const root = useSessions((state) => {
          const summary = state.byId[sessionId];
          return summary && typeof summary.cwd === 'string' ? summary.cwd : '';
        });
        const isMain = useSessions((state) => {
          const summary = state.byId[sessionId];
          return Boolean(summary && summary.retainedBy && summary.retainedBy.mainView > 0);
        });
        const input = useInput((state) => state);
        const connectionRef = React.useRef(null);
        const viewerRef = React.useRef(null);
        if (viewerRef.current === null) {
          viewerRef.current = { sessionId, input, inputActions, root, isMain };
        } else {
          const viewer = viewerRef.current;
          viewer.sessionId = sessionId;
          viewer.input = input;
          viewer.inputActions = inputActions;
          viewer.root = root;
          viewer.isMain = isMain;
        }

        React.useEffect(() => {
          if (typeof sessionId !== 'string' || !sessionId) return undefined;
          const connection = acquireConnection(sessionId, root);
          const viewer = viewerRef.current;
          connection.viewers.add(viewer);
          connectionRef.current = connection;
          return () => {
            if (connectionRef.current === connection) connectionRef.current = null;
            connection.viewers.delete(viewer);
            releaseConnection(connection);
          };
        }, [sessionId]);

        React.useEffect(() => {
          const connection = connectionRef.current;
          if (connection) connection.root = root;
        }, [root]);

        React.useEffect(() => {
          if (!isMain) return;
          const connection = connectionRef.current;
          if (connection) void reportPresence(connection);
        }, [isMain, sessionId]);

        return null;
      };
    }

    function apply(ctx) {
      const Subscriber = createSubscriber();
      ctx.slots.inject('conversation.session.header.actions', () =>
        ctx.slots.register({
          name: 'conversation.session.header.actions',
          id: 'dsh-vscode-connector.subscriber.header',
          order: 1000
        }, Subscriber)
      );
      ctx.slots.inject('conversation.hero.options', () =>
        ctx.slots.register({
          name: 'conversation.hero.options',
          id: 'dsh-vscode-connector.subscriber.hero',
          order: 1000
        }, Subscriber)
      );
      if (typeof ctx.effect === 'function') {
        ctx.effect(() => {
          const onFocusEvent = () => { reportActivePresence(true); };
          const onVisibilityChange = () => {
            if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
              reportActivePresence(true);
            }
          };
          const onInteract = () => { reportActivePresence(false); };
          window.addEventListener('focus', onFocusEvent);
          document.addEventListener('visibilitychange', onVisibilityChange);
          document.addEventListener('focusin', onInteract, true);
          document.addEventListener('pointerdown', onInteract, true);
          return () => {
            window.removeEventListener('focus', onFocusEvent);
            document.removeEventListener('visibilitychange', onVisibilityChange);
            document.removeEventListener('focusin', onInteract, true);
            document.removeEventListener('pointerdown', onInteract, true);
            lastActivePresenceAt = 0;
            closeAllConnections();
          };
        });
      }
    }

    return {
      inject: ['slots', 'sessions'],
      apply
    };
  }
});
