let inMemoryCsrfToken = null;

function readCookie(name) {
  if (typeof document === 'undefined') return null;
  const match = document.cookie
    .split(';')
    .map((c) => c.trim())
    .find((c) => c.startsWith(`${name}=`));
  return match ? decodeURIComponent(match.slice(name.length + 1)) : null;
}

export function setCsrfToken(token) {
  inMemoryCsrfToken = token || null;
}

export function getCsrfToken() {
  return inMemoryCsrfToken || readCookie('fieldsync_csrf');
}

export class ApiError extends Error {
  constructor(message, { status = 0, code = 'NETWORK_ERROR', isNetworkError = false } = {}) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.isNetworkError = isNetworkError;
  }
}

async function apiFetch(path, options = {}) {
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

  let response;
  try {
    response = await fetch(path, {
      ...options,
      method,
      headers,
      credentials: 'include',
    });
  } catch (err) {
    throw new ApiError('Server unreachable or network offline.', {
      status: 0,
      code: 'NETWORK_ERROR',
      isNetworkError: true,
    });
  }

  if (response.status === 204) {
    return null;
  }

  let json = null;
  try {
    json = await response.json();
  } catch {
    // Non-JSON response
  }

  if (!response.ok) {
    throw new ApiError(json?.error?.message || `Request failed with status ${response.status}`, {
      status: response.status,
      code: json?.error?.code || 'HTTP_ERROR',
      isNetworkError: false,
    });
  }

  return json;
}

export const apiClient = {
  async checkServerHealth() {
    try {
      await apiFetch('/api/health', { method: 'GET' });
      return true;
    } catch {
      return false;
    }
  },

  async login(email, password) {
    const data = await apiFetch('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ email, password }),
    });
    if (data?.csrfToken) {
      setCsrfToken(data.csrfToken);
    }
    return data.user;
  },

  async logout() {
    try {
      await apiFetch('/api/auth/logout', { method: 'POST' });
    } finally {
      setCsrfToken(null);
    }
  },

  async getMe() {
    const data = await apiFetch('/api/auth/me', { method: 'GET' });
    return data.user;
  },

  async fetchBootstrapSnapshot() {
    return apiFetch('/api/sync/bootstrap', { method: 'GET' });
  },

  async fetchAuthorizedJobs() {
    const data = await apiFetch('/api/jobs?limit=100', { method: 'GET' });
    return data.jobs || [];
  },

  async fetchConflicts(status = 'OPEN', jobId = null) {
    const params = new URLSearchParams({ status });
    if (jobId) params.set('jobId', jobId);
    const data = await apiFetch(`/api/conflicts?${params.toString()}`, { method: 'GET' });
    return data.conflicts || [];
  },

  async fetchConflictDetail(conflictId) {
    const data = await apiFetch(`/api/conflicts/${conflictId}`, { method: 'GET' });
    return data.conflict;
  },

  async resolveConflict(conflictId, { expectedServerVersion, resolutionOperationId, resolutionAction, resolvedValues = null }) {
    return apiFetch(`/api/conflicts/${conflictId}/resolve`, {
      method: 'POST',
      body: JSON.stringify({
        expectedServerVersion,
        resolutionOperationId,
        resolutionAction,
        resolvedValues,
      }),
    });
  },
};
