import { getCsrfToken } from '../services/apiClient.js';

export class AuthRequiredError extends Error {
  constructor(message = 'Authentication required to continue synchronization.') {
    super(message);
    this.name = 'AuthRequiredError';
    this.status = 401;
  }
}

export class RetryableSyncError extends Error {
  constructor(message, { status = 0, retryAfterMs = null } = {}) {
    super(message);
    this.name = 'RetryableSyncError';
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

export class PermanentSyncError extends Error {
  constructor(message, { status = 400, code = 'PERMANENT_SYNC_ERROR' } = {}) {
    super(message);
    this.name = 'PermanentSyncError';
    this.status = status;
    this.code = code;
  }
}

export function parseRetryAfterHeader(headerValue, nowMs = Date.now()) {
  if (!headerValue) return null;
  const trimmed = String(headerValue).trim();
  if (/^\d+$/.test(trimmed)) {
    return Number(trimmed) * 1000;
  }
  const dateMs = Date.parse(trimmed);
  if (!Number.isNaN(dateMs)) {
    return Math.max(0, dateMs - nowMs);
  }
  return null;
}

export function createHttpSyncTransport({
  baseUrl = '',
  fetchImpl = (...args) => fetch(...args),
  requestTimeoutMs = 10000,
  nowFn = Date.now,
} = {}) {
  async function requestJson(path, options = {}) {
    const method = options.method || 'GET';
    const headers = {
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
      ...(options.headers || {}),
    };

    if (method !== 'GET' && method !== 'HEAD') {
      const csrf = getCsrfToken();
      if (csrf) {
        headers['X-CSRF-Token'] = csrf;
      }
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), requestTimeoutMs);

    let response;
    try {
      response = await fetchImpl(`${baseUrl}${path}`, {
        ...options,
        method,
        headers,
        credentials: 'include',
        signal: controller.signal,
      });
    } catch (err) {
      if (err?.name === 'AbortError') {
        throw new RetryableSyncError('Sync request timed out.', { status: 408 });
      }
      throw new RetryableSyncError('Network error or server unreachable.', { status: 0 });
    } finally {
      clearTimeout(timer);
    }

    let body = null;
    try {
      body = await response.json();
    } catch {
      body = null;
    }

    if (response.status === 401) {
      throw new AuthRequiredError(body?.error?.message || 'Session expired. Re-authentication required.');
    }

    if (response.status === 429 || response.status === 408 || response.status >= 500) {
      const retryAfterMs = parseRetryAfterHeader(response.headers?.get?.('retry-after'), nowFn());
      throw new RetryableSyncError(
        body?.error?.message || `Retryable server error (${response.status}).`,
        { status: response.status, retryAfterMs }
      );
    }

    if (!response.ok) {
      throw new PermanentSyncError(
        body?.error?.message || `Sync request rejected (${response.status}).`,
        { status: response.status, code: body?.error?.code || 'PERMANENT_SYNC_ERROR' }
      );
    }

    return body;
  }

  return {
    async bootstrap() {
      return requestJson('/api/sync/bootstrap', { method: 'GET' });
    },

    async pullChanges(cursor = 0, limit = 50) {
      return requestJson(`/api/sync/pull?cursor=${encodeURIComponent(cursor)}&limit=${encodeURIComponent(limit)}`, {
        method: 'GET',
      });
    },

    async pushBatch(operations, clientSyncId = `sync-${crypto.randomUUID()}`) {
      return requestJson('/api/sync/push', {
        method: 'POST',
        body: JSON.stringify({ clientSyncId, operations }),
      });
    },

    async getAttachmentStatus(attachmentId) {
      return requestJson(`/api/attachments/${encodeURIComponent(attachmentId)}/status`, {
        method: 'GET',
      });
    },

    async initiateAttachment(payload) {
      return requestJson('/api/attachments/initiate', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
    },

    async uploadAttachmentBinary(attachmentId, blob, { mimeType, checksumSha256 }) {
      const headers = {
        'Content-Type': mimeType || 'application/octet-stream',
      };
      if (checksumSha256) {
        headers['X-Attachment-Sha256'] = checksumSha256;
      }
      return requestJson(`/api/attachments/${encodeURIComponent(attachmentId)}/upload`, {
        method: 'PUT',
        headers,
        body: blob,
      });
    },

    async finalizeAttachment(attachmentId, { operationId, deviceId }) {
      return requestJson(`/api/attachments/${encodeURIComponent(attachmentId)}/finalize`, {
        method: 'POST',
        body: JSON.stringify({ operationId, deviceId }),
      });
    },
  };
}
