import React, { useState } from 'react';

export function LoginPage({ onLogin, serverReachable, authMessage }) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState(null);
  const [submitting, setSubmitting] = useState(false);

  async function handleSubmit(e) {
    e.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      await onLogin(email.trim(), password);
    } catch (err) {
      setError(err?.message || 'Sign in failed.');
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <main className="flex min-h-screen items-center justify-center bg-slate-100 px-4 py-8">
      <section className="w-full max-w-md rounded-xl border border-slate-200 bg-white p-6 shadow-sm">
        <div className="mb-6">
          <h1 className="text-2xl font-bold text-slate-900">FieldSync</h1>
          <p className="mt-1 text-sm text-slate-600">
            Offline-first equipment inspection &amp; maintenance platform
          </p>
        </div>

        {!serverReachable && (
          <div
            role="status"
            className="mb-4 rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900"
          >
            Server is currently unreachable. Initial sign-in and job bootstrap require an online
            connection; previously bootstrapped accounts can work offline on this device.
          </div>
        )}

        {authMessage && (
          <div
            role="status"
            className="mb-4 rounded-lg border border-sky-300 bg-sky-50 p-3 text-sm text-sky-900"
          >
            {authMessage}
          </div>
        )}

        {error && (
          <div
            role="alert"
            aria-live="assertive"
            className="mb-4 rounded-lg border border-red-300 bg-red-50 p-3 text-sm text-red-900"
          >
            {error}
          </div>
        )}

        <form onSubmit={handleSubmit} method="POST" className="space-y-4">
          <div>
            <label htmlFor="email" className="block text-sm font-medium text-slate-800">
              Email address
            </label>
            <input
              id="email"
              name="email"
              type="email"
              autoComplete="username"
              spellCheck={false}
              required
              enterKeyHint="next"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              className="mt-1 block min-h-12 w-full rounded-lg border border-slate-400 px-3 py-2 text-base text-slate-900"
            />
          </div>

          <div>
            <div className="flex items-center justify-between">
              <label htmlFor="password" className="block text-sm font-medium text-slate-800">
                Password
              </label>
              <button
                type="button"
                aria-pressed={showPassword}
                onClick={() => setShowPassword((prev) => !prev)}
                className="text-xs font-medium text-sky-700 hover:underline"
              >
                {showPassword ? 'Hide password' : 'Show password'}
              </button>
            </div>
            <input
              id="password"
              name="password"
              type={showPassword ? 'text' : 'password'}
              autoComplete="current-password"
              required
              enterKeyHint="done"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              className="mt-1 block min-h-12 w-full rounded-lg border border-slate-400 px-3 py-2 text-base text-slate-900"
            />
          </div>

          <button
            type="submit"
            disabled={submitting}
            className="min-h-12 w-full rounded-lg bg-slate-900 px-4 py-3 text-base font-semibold text-white hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-60"
          >
            {submitting ? 'Signing in...' : 'Sign In'}
          </button>
        </form>

        <p className="mt-5 text-xs text-slate-500">
          Security notice: Auth sessions use HttpOnly cookies. Job snapshots cached for offline use
          are partitioned per user account in IndexedDB.
        </p>
      </section>
    </main>
  );
}
