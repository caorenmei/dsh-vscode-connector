window.__ModuleLoader__.load({
  id: 'dsh-vscode-connector',
  factory(require) {
    const React = require('react');
    const MODULE_ID = 'dsh-vscode-connector';
    const EVENT_PATH = '/dsh-vscode-connector/events';
    const ACK_PATH = '/dsh-vscode-connector/ack';
    const PRESENCE_PATH = '/dsh-vscode-connector/presence';
    const MAX_PROCESSED = 300;
    const connections = new Map();
    const processedRequests = new Set();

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

    function sameRoot(left, right) {
      return typeof left === 'string'
        && typeof right === 'string'
        && left.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
          === right.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
    }

    function endpoint(resourcePath) {
      return new URL(resourcePath, window.location.origin).toString();
    }

    function pageIsFocused() {
      return typeof document !== 'undefined'
        && document.visibilityState === 'visible'
        && (typeof document.hasFocus !== 'function' || document.hasFocus());
    }

    function isExpired(message) {
      return typeof message.expiresAt === 'number' && Date.now() >= message.expiresAt;
    }

    async function reportPresence(connection) {
      if (connection.closed || !connection.subscriberId || !pageIsFocused()) return;
      try {
        await fetch(endpoint(PRESENCE_PATH), {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ subscriberId: connection.subscriberId })
        });
      } catch {
        // The Host simply keeps the previous focus ordering until the next report.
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

    async function appendReference(connection, text) {
      let lastReason = 'no-input';
      for (let attempt = 0; attempt < 8; attempt++) {
        if (connection.closed) return { ok: false, reason: 'stale-session' };
        const latest = connection.latest;
        if (!latest || !latest.inputActions || !latest.input) {
          lastReason = 'no-input';
          await delay(20);
          continue;
        }
        const input = latest.input;
        if (input.phase !== 'plain') return { ok: false, reason: 'busy' };
        if (!sameRoot(latest.root, connection.root)) return { ok: false, reason: 'stale-session' };

        const separator = input.draft.length > 0 && !/\s$/.test(input.draft) ? ' ' : '';
        const span = {
          start: input.draft.length,
          end: input.draft.length,
          draftRev: input.draftRev
        };
        // The native input actions guard the edit against a stale draftRev.
        // A false result usually means React has not published the new draft yet.
        if (latest.inputActions.insertText(separator + text + ' ', span)) return { ok: true };
        lastReason = 'draft-changed';
        await delay(20 + attempt * 15);
      }
      return { ok: false, reason: lastReason };
    }

    async function insertNativeReference(connection, reference) {
      const latest = connection.latest;
      if (connection.closed || !latest || !latest.inputActions || !latest.input) {
        return { inserted: false, reason: 'no-input' };
      }
      if (latest.input.phase !== 'plain') return { inserted: false, reason: 'busy' };
      if (!sameRoot(latest.root, connection.root)) return { inserted: false, reason: 'stale-session' };

      const ctx = connection.context;
      const sessions = ctx && (ctx.sessions || (typeof ctx.get === 'function' ? ctx.get('sessions') : undefined));
      const conversation = ctx && (ctx.conversation || (typeof ctx.get === 'function' ? ctx.get('conversation') : undefined));
      let sessionInput;
      try {
        const binding = sessions && sessions.binding(connection.sessionId);
        if (!binding) return { inserted: false, reason: 'no-native-input' };
        sessionInput = conversation && conversation.input && conversation.input.for(binding.ctx);
      } catch {
        return { inserted: false, reason: 'no-native-input' };
      }
      if (!sessionInput || typeof sessionInput.addReferences !== 'function') {
        return { inserted: false, reason: 'no-native-input' };
      }
      try {
        if (typeof sessionInput.canInsertReferences === 'function' && !sessionInput.canInsertReferences()) {
          return { inserted: false, reason: 'busy' };
        }
      } catch {
        return { inserted: false, reason: 'no-native-input' };
      }

      let accepted = false;
      try {
        accepted = sessionInput.addReferences([{
          source: 'reference',
          ref: reference.mention,
          label: reference.label,
          appearance: 'file',
          clipboardText: reference.mention
        }]);
      } catch {
        return { inserted: false, reason: 'native-error' };
      }
      if (!accepted) return { inserted: false, reason: 'draft-changed' };
      if (!reference.lineText) return { inserted: true, ok: true };

      // addReferences leaves the caret immediately after the inserted chip and
      // its automatic space. captureInsertion returns that live selection in
      // the detect-coordinate span insertText expects (a chip counts as one
      // character there, not as its full clipboard text). Replacing [start-1, end)
      // swaps only that automatic 1-char space for lineText + ' ', so lineText
      // sits flush against the chip with one trailing space and never touches
      // the chip itself (which is at [start-2, start-1)).
      for (let attempt = 0; attempt < 4; attempt++) {
        const actions = connection.latest && connection.latest.inputActions;
        if (actions) {
          const span = actions.captureInsertion();
          if (span) {
            const targetSpan = (span.start === span.end && Number.isInteger(span.start) && span.start >= 2)
              ? { start: span.start - 1, end: span.end, draftRev: span.draftRev }
              : { start: span.start, end: span.end, draftRev: span.draftRev };
            if (actions.insertText(reference.lineText + ' ', targetSpan)) {
              return { inserted: true, ok: true };
            }
          }
        }
        await Promise.resolve();
      }
      return { inserted: true, ok: false, reason: 'partial-line-text' };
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
      if (message.nativeReference) {
        const nativeOutcome = await insertNativeReference(connection, message.nativeReference);
        if (nativeOutcome.ok) {
          rememberRequest(message.requestId);
          await acknowledge(message, true);
          return;
        }
        if (nativeOutcome.inserted) {
          await acknowledge(message, false, nativeOutcome.reason);
          return;
        }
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
      if (connection.presenceHandlers) {
        window.removeEventListener('focus', connection.presenceHandlers);
        if (typeof document !== 'undefined') {
          document.removeEventListener('visibilitychange', connection.presenceHandlers);
        }
        connection.presenceHandlers = null;
      }
      if (connection.source) connection.source.close();
      connection.source = null;
      connection.queue = Promise.resolve();
      if (connections.get(connection.sessionId) === connection) {
        connections.delete(connection.sessionId);
      }
    }

    function openConnection(connection) {
      if (typeof EventSource !== 'function') return;
      const url = new URL(endpoint(EVENT_PATH));
      url.searchParams.set('sessionId', connection.sessionId);
      url.searchParams.set('root', connection.root);
      if (!connection.presenceHandlers) {
        connection.presenceHandlers = () => { void reportPresence(connection); };
        window.addEventListener('focus', connection.presenceHandlers);
        if (typeof document !== 'undefined') {
          document.addEventListener('visibilitychange', connection.presenceHandlers);
        }
      }
      const connect = () => {
        if (connection.closed) return;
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

    function acquireConnection(sessionId, root, context) {
      let connection = connections.get(sessionId);
      if (connection && sameRoot(connection.root, root)) {
        connection.refs += 1;
        connection.context = context;
        return connection;
      }
      if (connection) closeConnection(connection);
      connection = {
        sessionId,
        root,
        refs: 1,
        closed: false,
        source: null,
        retryTimer: undefined,
        retryDelay: 1000,
        subscriberId: '',
        context,
        presenceHandlers: null,
        latest: null,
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

    function createSubscriber(context) {
      return function VSCodeConnectorSubscriber(props) {
        const sessionId = props.sessionId;
        const useInput = props.useInput;
        const useSessions = props.useSessions;
        const inputActions = props.inputActions;
        const root = useSessions((state) => {
          const summary = state.byId[sessionId];
          return summary && typeof summary.cwd === 'string' ? summary.cwd : '';
        });
        const input = useInput((state) => state);
        const connectionRef = React.useRef(null);
        const latest = { input, inputActions, sessionId, root };
        if (connectionRef.current) connectionRef.current.latest = latest;

        React.useEffect(() => {
          if (!root) return undefined;
          const connection = acquireConnection(sessionId, root, context);
          connectionRef.current = connection;
          connection.latest = latest;
          return () => {
            if (connectionRef.current === connection) connectionRef.current = null;
            releaseConnection(connection);
          };
        }, [sessionId, root]);

        return null;
      };
    }

    function apply(ctx) {
      const Subscriber = createSubscriber(ctx);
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
        ctx.effect(() => () => closeAllConnections());
      }
    }

    return {
      inject: ['slots', 'sessions', 'conversation'],
      apply
    };
  }
});
