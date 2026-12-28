/**
 * Deterministic test/development-only fault injection harness.
 * Never activates when NODE_ENV === 'production' or enableFaultInjection !== true.
 */

export function createSeededRng(seed = 1337) {
  let state = seed >>> 0;
  return () => {
    state += 0x6d2b79f5;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t ^= t + Math.imul(t ^ (t >>> 7), 61 | t);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function createFaultController({ seed = 1337, initialRules = [] } = {}) {
  const rng = createSeededRng(seed);
  const rules = [...initialRules];
  const counters = new Map();
  const events = [];

  function recordEvent(type, req, details = {}) {
    events.push({
      type,
      method: req.method,
      path: req.path,
      at: new Date().toISOString(),
      ...details,
    });
  }

  function nextMatch(req) {
    const headerRaw = req.get('x-fieldsync-fault');
    if (headerRaw) {
      try {
        const parsed = JSON.parse(headerRaw);
        if (parsed && parsed.mode) {
          return { rule: parsed, fromHeader: true };
        }
      } catch {
        return { rule: { mode: String(headerRaw).trim() }, fromHeader: true };
      }
    }

    for (let i = 0; i < rules.length; i += 1) {
      const rule = rules[i];
      if (rule.remaining !== undefined && rule.remaining <= 0) continue;
      if (rule.method && rule.method.toUpperCase() !== req.method.toUpperCase()) continue;
      if (rule.pathPrefix && !req.path.startsWith(rule.pathPrefix)) continue;
      if (rule.probability !== undefined && rng() >= rule.probability) continue;

      if (rule.remaining !== undefined) {
        rule.remaining -= 1;
      }
      return { rule, fromHeader: false };
    }

    return null;
  }

  return {
    addRule(rule) {
      rules.push({ ...rule });
    },
    clearRules() {
      rules.length = 0;
      counters.clear();
    },
    getEvents() {
      return [...events];
    },
    clearEvents() {
      events.length = 0;
    },
    evaluateRequest(req) {
      return nextMatch(req);
    },
    recordEvent,
  };
}

export function createFaultInjectionMiddleware({ config, controller = null }) {
  if (!config || config.isProduction || !config.enableFaultInjection) {
    return (_req, _res, next) => next();
  }

  const activeController = controller || createFaultController();

  return async (req, res, next) => {
    const matched = activeController.evaluateRequest(req);
    if (!matched) {
      return next();
    }

    const { rule } = matched;
    const requestId = req.requestId || 'req-fault';

    if (rule.delayMs && Number(rule.delayMs) > 0) {
      activeController.recordEvent('LATENCY', req, { delayMs: Number(rule.delayMs) });
      await new Promise((resolve) => setTimeout(resolve, Number(rule.delayMs)));
    }

    if (rule.mode === 'HTTP_503') {
      activeController.recordEvent('HTTP_503', req);
      res.locals.errorCode = 'INJECTED_SERVICE_UNAVAILABLE';
      return res.status(503).json({
        error: {
          code: 'INJECTED_SERVICE_UNAVAILABLE',
          message: 'Injected 503 service unavailable fault.',
          retryable: true,
          requestId,
          details: [],
        },
      });
    }

    if (rule.mode === 'HTTP_429') {
      const retryAfter = String(rule.retryAfterSec ?? 1);
      activeController.recordEvent('HTTP_429', req, { retryAfter });
      res.locals.errorCode = 'INJECTED_RATE_LIMIT';
      res.setHeader('Retry-After', retryAfter);
      return res.status(429).json({
        error: {
          code: 'INJECTED_RATE_LIMIT',
          message: 'Injected 429 rate limit fault.',
          retryable: true,
          requestId,
          details: [],
        },
      });
    }

    if (rule.mode === 'DROP_AFTER_COMMIT') {
      const origJson = res.json.bind(res);
      res.json = (body) => {
        activeController.recordEvent('DROP_AFTER_COMMIT', req, {
          committedStatus: res.statusCode,
        });
        if (res.socket && !res.socket.destroyed) {
          res.socket.destroy(new Error('Injected response drop after DB commit'));
          return res;
        }
        res.destroy(new Error('Injected response drop after DB commit'));
        return res;
      };
      // Preserve reference in case error path needs cleanup
      res._origJsonForTest = origJson;
    }

    return next();
  };
}
