// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AdminUsersPanel } from '../src/features/admin/AdminUsersPanel.jsx';
import { JobDetail } from '../src/features/jobs/JobDetail.jsx';
import { SupervisorPanel } from '../src/features/jobs/SupervisorPanel.jsx';
import { SyncCenter } from '../src/features/sync/SyncCenter.jsx';

describe('Phase 9 Product UI, Sync Transparency, Draft Preservation & Role Controls', () => {
  beforeEach(() => {
    window.sessionStorage.clear();
  });

  it('SyncCenter displays exact persisted store counts, honest offline vs API reachability, and device-scope disclaimer', async () => {
    const onRetryOp = vi.fn();
    const onRetryAtt = vi.fn();
    const onSyncNow = vi.fn();

    render(
      React.createElement(SyncCenter, {
        operations: [
          { operationId: 'op-1', localSeq: 1, operationType: 'UPDATE_STATUS', syncStatus: 'PENDING' },
          { operationId: 'op-2', localSeq: 2, operationType: 'ADD_NOTE', syncStatus: 'RETRY_WAIT', lastError: '503' },
          { operationId: 'op-3', localSeq: 3, operationType: 'UPDATE_STATUS', syncStatus: 'FAILED', lastError: '403' },
          { operationId: 'op-4', localSeq: 4, operationType: 'UPDATE_STATUS', syncStatus: 'CONFLICT' },
          { operationId: 'op-5', localSeq: 5, operationType: 'ADD_NOTE', syncStatus: 'ACKNOWLEDGED' },
        ],
        attachments: [
          { id: 'att-1', fileName: 'a.png', uploadStatus: 'RETRY_WAIT' },
          { id: 'att-2', fileName: 'b.png', uploadStatus: 'UPLOADED' },
        ],
        navigatorOnline: true,
        serverReachable: false,
        isOfflineSession: true,
        lastSyncAt: null,
        lastBootstrapAt: '2026-12-03T10:00:00.000Z',
        storageInfo: { persisted: false },
        isSyncing: false,
        onSyncNow,
        onRetryOperation: onRetryOp,
        onRetryAttachment: onRetryAtt,
      })
    );

    expect(screen.getByTestId('sync-count-pending').textContent).toContain('1');
    expect(screen.getByTestId('sync-count-retryable').textContent).toContain('2');
    expect(screen.getByTestId('sync-count-permanent').textContent).toContain('1');
    expect(screen.getByTestId('sync-count-conflicts').textContent).toContain('1');
    expect(screen.getByTestId('sync-count-acknowledged').textContent).toContain('2');
    expect(screen.getByText(/Browser reports online/i)).toBeTruthy();
    expect(screen.getByText(/Unsent edits on other worker devices are never visible here/i)).toBeTruthy();

    fireEvent.click(screen.getByTestId('sync-center-retry-all'));
    await waitFor(() => {
      expect(onRetryOp).toHaveBeenCalledWith('op-2');
      expect(onRetryAtt).toHaveBeenCalledWith('att-1');
    });
  });

  it('preserves unsynced inspection note drafts per job across navigation and clears after save', async () => {
    const user = { id: 'u-draft', role: 'FIELD_WORKER' };
    const job1 = {
      id: 'job-d1',
      title: 'Job One',
      equipmentId: 'EQ-1',
      location: 'Bay 1',
      priority: 'MEDIUM',
      status: 'ASSIGNED',
      serverVersion: 1,
      syncStatus: 'SYNCED',
      pendingOpCount: 0,
      checklistItems: [],
      notes: [],
      attachments: [],
    };
    const job2 = { ...job1, id: 'job-d2', title: 'Job Two' };
    const localEditService = { addNote: vi.fn().mockResolvedValue({}) };

    const { rerender } = render(
      React.createElement(JobDetail, {
        job: job1,
        operations: [],
        localAttachments: [],
        user,
        localEditService,
        queueRepo: {},
      })
    );

    const textarea = screen.getByLabelText('Add inspection note');
    fireEvent.change(textarea, { target: { value: 'Draft valve pressure 42 PSI' } });

    // Navigate to Job 2
    rerender(
      React.createElement(JobDetail, {
        job: job2,
        operations: [],
        localAttachments: [],
        user,
        localEditService,
        queueRepo: {},
      })
    );
    expect(screen.getByLabelText('Add inspection note').value).toBe('');

    // Return to Job 1 -> unsynced draft still preserved!
    rerender(
      React.createElement(JobDetail, {
        job: job1,
        operations: [],
        localAttachments: [],
        user,
        localEditService,
        queueRepo: {},
      })
    );
    expect(screen.getByLabelText('Add inspection note').value).toBe('Draft valve pressure 42 PSI');

    // Submit clears persisted draft
    fireEvent.click(screen.getByRole('button', { name: 'Save Note Locally' }));
    await waitFor(() => expect(localEditService.addNote).toHaveBeenCalledTimes(1));
    expect(screen.getByLabelText('Add inspection note').value).toBe('');
  });

  it('renders SupervisorPanel progress disclaimer & AdminUsersPanel self-protection cleanly', async () => {
    const onCreateUser = vi.fn().mockResolvedValue({ email: 'new@local', role: 'FIELD_WORKER' });
    const admin = { id: 'adm-1', email: 'adm@local', role: 'ADMIN' };
    const users = [
      { id: 'adm-1', name: 'Admin', email: 'adm@local', role: 'ADMIN', isActive: true },
      { id: 'wrk-1', name: 'Worker', email: 'wrk@local', role: 'FIELD_WORKER', isActive: true },
    ];

    render(
      React.createElement(
        React.Fragment,
        null,
        React.createElement(SupervisorPanel, {
          user: admin,
          jobs: [{ id: 'j1', status: 'IN_PROGRESS', title: 'Job A', serverVersion: 1, assignees: [] }],
          workers: [users[1]],
          serverReachable: true,
        }),
        React.createElement(AdminUsersPanel, {
          user: admin,
          users,
          serverReachable: true,
          onRefresh: vi.fn(),
          onCreateUser,
          onUpdateUser: vi.fn(),
        })
      )
    );

    expect(screen.getByText(/unsent offline edits on worker devices are not visible here/i)).toBeTruthy();
    expect(screen.getByLabelText('Role for adm@local').disabled).toBe(true);
    expect(screen.getByLabelText('Role for wrk@local').disabled).toBe(false);
  });
});
