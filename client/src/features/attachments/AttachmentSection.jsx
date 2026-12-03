import React, { useState } from 'react';

const STATUS_BADGE = {
  LOCAL: 'bg-slate-200 text-slate-900',
  PENDING: 'bg-amber-200 text-amber-950',
  UPLOADING: 'bg-sky-200 text-sky-950',
  RETRY_WAIT: 'bg-orange-200 text-orange-950',
  UPLOADED: 'bg-emerald-200 text-emerald-950',
  FAILED: 'bg-rose-200 text-rose-950',
};

function formatBytes(bytes) {
  if (!Number.isFinite(bytes)) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function AttachmentSection({
  jobId,
  localAttachments = [],
  serverAttachments = [],
  onCaptureFile,
  onRetryAttachment,
  onDiscardAttachment,
}) {
  const [capturing, setCapturing] = useState(false);
  const [error, setError] = useState(null);
  const [feedback, setFeedback] = useState(null);

  async function handleFileChange(e) {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file || !onCaptureFile) return;

    setError(null);
    setFeedback(null);
    setCapturing(true);
    try {
      await onCaptureFile(jobId, file);
      setFeedback(`Attachment "${file.name}" saved locally to IndexedDB queue.`);
    } catch (err) {
      setError(err?.message || 'Failed to save attachment locally.');
    } finally {
      setCapturing(false);
    }
  }

  async function handleRetry(id) {
    if (!onRetryAttachment) return;
    setError(null);
    try {
      await onRetryAttachment(id);
    } catch (err) {
      setError(err?.message || 'Failed to queue attachment retry.');
    }
  }

  async function handleDiscard(id) {
    if (!onDiscardAttachment) return;
    setError(null);
    try {
      await onDiscardAttachment(id);
    } catch (err) {
      setError(err?.message || 'Failed to discard local attachment.');
    }
  }

  return (
    <div className="border-t border-slate-200 pt-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="text-sm font-semibold text-slate-900">
            Inspection Attachments
          </h3>
          <p className="text-xs text-slate-500">
            Max 10 MB • JPG, PNG, WebP, PDF, or plain text. Saved offline with SHA-256 verification.
          </p>
        </div>

        <label className="cursor-pointer rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs font-semibold text-slate-800 hover:bg-slate-50">
          {capturing ? 'Saving locally...' : 'Add Attachment'}
          <input
            type="file"
            data-testid="attachment-file-input"
            accept="image/jpeg,image/png,image/webp,application/pdf,text/plain"
            disabled={capturing}
            onChange={handleFileChange}
            className="sr-only"
          />
        </label>
      </div>

      {error && (
        <div
          role="alert"
          data-testid="attachment-error-banner"
          className="mt-2 rounded-lg border border-red-300 bg-red-50 p-2.5 text-xs font-medium text-red-900"
        >
          {error}
        </div>
      )}

      {feedback && !error && (
        <div
          role="status"
          data-testid="attachment-success-banner"
          className="mt-2 rounded-lg border border-emerald-300 bg-emerald-50 p-2.5 text-xs text-emerald-900"
        >
          {feedback}
        </div>
      )}

      {localAttachments.length > 0 && (
        <ul data-testid="local-attachment-list" className="mt-3 space-y-2 text-xs">
          {localAttachments.map((att) => {
            const canRetry = att.uploadStatus === 'FAILED' || att.uploadStatus === 'RETRY_WAIT';
            const canDiscard = att.uploadStatus !== 'UPLOADING' && att.uploadStatus !== 'UPLOADED';
            return (
              <li
                key={att.id}
                data-testid={`local-attachment-${att.id}`}
                className="rounded-lg border border-slate-200 bg-slate-50 p-3"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-semibold text-slate-900">
                    {att.fileName}{' '}
                    <span className="font-normal text-slate-500">({formatBytes(att.fileSize)})</span>
                  </span>
                  <div className="flex items-center gap-2">
                    <span
                      data-testid={`attachment-status-${att.id}`}
                      className={`rounded px-2 py-0.5 text-[11px] font-semibold ${
                        STATUS_BADGE[att.uploadStatus] || 'bg-slate-200 text-slate-900'
                      }`}
                    >
                      {att.uploadStatus}
                    </span>
                    {canRetry && (
                      <button
                        type="button"
                        onClick={() => handleRetry(att.id)}
                        className="rounded bg-sky-700 px-2 py-0.5 text-[11px] font-semibold text-white hover:bg-sky-600"
                      >
                        Retry Upload
                      </button>
                    )}
                    {canDiscard && (
                      <button
                        type="button"
                        onClick={() => handleDiscard(att.id)}
                        className="rounded bg-rose-700 px-2 py-0.5 text-[11px] font-semibold text-white hover:bg-rose-600"
                      >
                        Discard
                      </button>
                    )}
                  </div>
                </div>

                <div className="mt-1 flex flex-wrap gap-x-4 text-[11px] font-mono text-slate-600">
                  <span>SHA-256: {att.checksumSha256?.slice(0, 12)}...</span>
                  <span>Attempts: {att.attemptCount ?? 0}</span>
                  {att.verifiedAt && <span>Verified: {new Date(att.verifiedAt).toLocaleTimeString()}</span>}
                </div>

                {att.uploadStatus === 'UPLOADING' && (
                  <div className="mt-2">
                    <progress
                      value={att.progressPercent || 0}
                      max="100"
                      aria-label={`Upload progress for ${att.fileName}`}
                      className="h-2 w-full overflow-hidden rounded"
                    />
                  </div>
                )}

                {att.lastError && (
                  <p className="mt-1 text-[11px] text-rose-700">{att.lastError}</p>
                )}
              </li>
            );
          })}
        </ul>
      )}

      {serverAttachments.length > 0 && (
        <div className="mt-3">
          <div className="text-xs font-semibold text-slate-700">
            Verified Server Attachments ({serverAttachments.length})
          </div>
          <ul data-testid="server-attachment-list" className="mt-1.5 space-y-1.5 text-xs">
            {serverAttachments.map((att) => (
              <li
                key={att.id}
                className="flex flex-wrap items-center justify-between gap-2 rounded border border-emerald-200 bg-emerald-50/50 px-3 py-2"
              >
                <span className="font-medium text-slate-900">
                  {att.fileName} ({formatBytes(Number(att.fileSize))})
                </span>
                <a
                  href={`/api/attachments/${encodeURIComponent(att.id)}/download`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="font-semibold text-sky-700 underline hover:text-sky-900"
                >
                  Download Verified File
                </a>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
