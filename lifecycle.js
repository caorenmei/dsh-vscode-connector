/**
 * Subscriber-driven upstream lifecycle controller. Pure coordination module so
 * index.js wiring and tests share the exact same start/stop policy:
 * upstream runs only while at least one browser composer is subscribed and
 * autoConnect is enabled.
 */
export function createLifecycle(options = {}) {
  const { bridge, upstream } = options;
  const autoConnect = options.autoConnect !== false;
  const stopDebounceMs = typeof options.stopDebounceMs === 'number' && options.stopDebounceMs > 0
    ? options.stopDebounceMs
    : 0;

  if (!bridge
    || typeof bridge.onDidChangeSubscribers !== 'function'
    || typeof bridge.subscriberCount !== 'function') {
    throw new Error('createLifecycle requires a bridge with onDidChangeSubscribers and subscriberCount');
  }
  if (!upstream || typeof upstream.start !== 'function' || typeof upstream.stop !== 'function') {
    throw new Error('createLifecycle requires an upstream client with start and stop');
  }

  let started = false;
  let disposed = false;
  let unsubscribe = null;
  let stopTimer = null;

  function clearStopTimer() {
    if (stopTimer !== null) {
      clearTimeout(stopTimer);
      stopTimer = null;
    }
  }

  function stopUpstreamSafely() {
    try {
      const result = upstream.stop();
      if (result && typeof result.catch === 'function') result.catch(() => {});
    } catch {
      // Upstream stop errors must not break Host lifecycle handling.
    }
  }

  function sync() {
    if (!started || disposed) return;
    const count = bridge.subscriberCount();
    if (autoConnect && count > 0) {
      clearStopTimer();
      try {
        upstream.start();
      } catch {
        // Retried on the next subscriber change.
      }
      return;
    }
    if (stopDebounceMs > 0) {
      if (stopTimer !== null) return;
      stopTimer = setTimeout(() => {
        stopTimer = null;
        if (disposed || !started) return;
        const current = bridge.subscriberCount();
        if (!autoConnect || current === 0) stopUpstreamSafely();
      }, stopDebounceMs);
      stopTimer.unref?.();
    } else {
      stopUpstreamSafely();
    }
  }

  return {
    start() {
      if (started || disposed) return;
      started = true;
      unsubscribe = bridge.onDidChangeSubscribers(() => {
        try {
          sync();
        } catch {
          // Ignore coordination errors; next change re-syncs.
        }
      });
      sync();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      started = false;
      clearStopTimer();
      if (typeof unsubscribe === 'function') {
        try { unsubscribe(); } catch { /* ignore */ }
      }
      unsubscribe = null;
      stopUpstreamSafely();
    }
  };
}
