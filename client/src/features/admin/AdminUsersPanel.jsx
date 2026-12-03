import React, { useState } from 'react';

export function AdminUsersPanel({
  user,
  users = [],
  loading = false,
  error = null,
  serverReachable,
  onRefresh,
  onCreateUser,
  onUpdateUser,
}) {
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [role, setRole] = useState('FIELD_WORKER');
  const [submitting, setSubmitting] = useState(false);
  const [actionError, setActionError] = useState(null);
  const [actionSuccess, setActionSuccess] = useState(null);

  if (!user || user.role !== 'ADMIN') return null;

  async function handleCreateSubmit(e) {
    e.preventDefault();
    if (!onCreateUser) return;
    setActionError(null);
    setActionSuccess(null);
    setSubmitting(true);
    try {
      const created = await onCreateUser({
        name: name.trim(),
        email: email.trim(),
        password,
        role,
      });
      setName('');
      setEmail('');
      setPassword('');
      setRole('FIELD_WORKER');
      setActionSuccess(`Account created for ${created.email} (${created.role}).`);
    } catch (err) {
      setActionError(err?.message || 'Failed to create user.');
    } finally {
      setSubmitting(false);
    }
  }

  async function handleUpdate(targetId, patch) {
    if (!onUpdateUser) return;
    setActionError(null);
    setActionSuccess(null);
    try {
      const updated = await onUpdateUser(targetId, patch);
      setActionSuccess(
        `Updated ${updated.email}: role=${updated.role}, status=${updated.isActive ? 'ACTIVE' : 'INACTIVE'}.`
      );
    } catch (err) {
      setActionError(err?.message || 'Failed to update user.');
    }
  }

  return (
    <section
      data-testid="admin-users-panel"
      aria-labelledby="admin-users-heading"
      className="mb-6 rounded-xl border border-slate-300 bg-white p-5 shadow-sm"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 pb-3">
        <div>
          <h2 id="admin-users-heading" className="text-base font-bold text-slate-900">
            Admin User &amp; Role Management ({users.length})
          </h2>
          <p className="text-xs text-slate-600">
            Create accounts, adjust roles, or deactivate accounts online. All changes are audited on the server.
          </p>
        </div>
        <button
          type="button"
          onClick={onRefresh}
          disabled={loading || !serverReachable}
          className="min-h-9 rounded-lg border border-slate-300 bg-slate-50 px-3 py-1.5 text-xs font-semibold text-slate-800 hover:bg-slate-100 disabled:opacity-50"
        >
          {loading ? 'Refreshing...' : 'Refresh Users'}
        </button>
      </div>

      {(error || actionError) && (
        <div role="alert" className="mt-3 rounded-lg border border-red-300 bg-red-50 p-2.5 text-xs text-red-900">
          {actionError || error}
        </div>
      )}

      {actionSuccess && !(error || actionError) && (
        <div role="status" className="mt-3 rounded-lg border border-emerald-300 bg-emerald-50 p-2.5 text-xs text-emerald-900">
          {actionSuccess}
        </div>
      )}

      <form
        data-testid="admin-create-user-form"
        onSubmit={handleCreateSubmit}
        className="mt-3 grid gap-2 rounded-lg border border-slate-200 bg-slate-50 p-3 sm:grid-cols-5"
      >
        <div>
          <label htmlFor="admin-new-name" className="block text-[11px] font-medium text-slate-700">
            Full Name
          </label>
          <input
            id="admin-new-name"
            required
            value={name}
            onChange={(e) => setName(e.target.value)}
            className="mt-1 min-h-9 w-full rounded border border-slate-400 bg-white px-2 py-1 text-xs"
          />
        </div>
        <div>
          <label htmlFor="admin-new-email" className="block text-[11px] font-medium text-slate-700">
            Email
          </label>
          <input
            id="admin-new-email"
            type="email"
            required
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            className="mt-1 min-h-9 w-full rounded border border-slate-400 bg-white px-2 py-1 text-xs"
          />
        </div>
        <div>
          <label htmlFor="admin-new-password" className="block text-[11px] font-medium text-slate-700">
            Password (8+ chars)
          </label>
          <input
            id="admin-new-password"
            type="password"
            minLength={8}
            required
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            className="mt-1 min-h-9 w-full rounded border border-slate-400 bg-white px-2 py-1 text-xs"
          />
        </div>
        <div>
          <label htmlFor="admin-new-role" className="block text-[11px] font-medium text-slate-700">
            Role
          </label>
          <select
            id="admin-new-role"
            value={role}
            onChange={(e) => setRole(e.target.value)}
            className="mt-1 min-h-9 w-full rounded border border-slate-400 bg-white px-2 py-1 text-xs"
          >
            <option value="FIELD_WORKER">FIELD_WORKER</option>
            <option value="SUPERVISOR">SUPERVISOR</option>
            <option value="ADMIN">ADMIN</option>
          </select>
        </div>
        <div className="flex items-end">
          <button
            type="submit"
            disabled={submitting || !serverReachable}
            className="min-h-9 w-full rounded bg-slate-900 px-3 py-1.5 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-50"
          >
            {submitting ? 'Creating...' : 'Create Account'}
          </button>
        </div>
      </form>

      {loading && users.length === 0 ? (
        <p className="mt-3 text-xs text-slate-500">Loading user directory...</p>
      ) : users.length === 0 ? (
        <p className="mt-3 text-xs text-slate-500">
          {serverReachable ? 'No users loaded yet.' : 'Connect online to view and manage user accounts.'}
        </p>
      ) : (
        <ul className="mt-3 divide-y divide-slate-200 rounded-lg border border-slate-200 text-xs">
          {users.map((u) => {
            const isSelf = u.id === user.id;
            return (
              <li key={u.id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
                <div>
                  <span className="font-semibold text-slate-900">{u.name}</span>{' '}
                  <span className="text-slate-600">({u.email})</span>
                  {isSelf && <span className="ml-2 text-[11px] font-medium text-sky-700">(You)</span>}
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <select
                    aria-label={`Role for ${u.email}`}
                    value={u.role}
                    disabled={!serverReachable || isSelf}
                    onChange={(e) => handleUpdate(u.id, { role: e.target.value })}
                    className="rounded border border-slate-300 bg-white px-2 py-1 text-xs disabled:opacity-50"
                  >
                    <option value="FIELD_WORKER">FIELD_WORKER</option>
                    <option value="SUPERVISOR">SUPERVISOR</option>
                    <option value="ADMIN">ADMIN</option>
                  </select>
                  <button
                    type="button"
                    disabled={!serverReachable || isSelf}
                    onClick={() => handleUpdate(u.id, { isActive: !u.isActive })}
                    className={`rounded px-2 py-1 text-[11px] font-semibold disabled:opacity-50 ${
                      u.isActive
                        ? 'bg-emerald-100 text-emerald-900 hover:bg-emerald-200'
                        : 'bg-slate-200 text-slate-800 hover:bg-slate-300'
                    }`}
                  >
                    {u.isActive ? 'Status: ACTIVE' : 'Status: INACTIVE'}
                  </button>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
