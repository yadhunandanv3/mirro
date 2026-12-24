import { describe, expect, it } from 'vitest';
import { deriveStatus } from '../../client/src/realtime/statusModel.js';

const base = { conn: 'connected', synced: true, role: 'editor', persistDegraded: false, serverRestarting: false, pending: 0, rejected: 0, attempt: 0, fatal: null, online: true };
const d = (patch, opts) => deriveStatus({ ...base, ...patch }, opts);

describe('deriveStatus: what the user is told', () => {
  it('shows Saved only when synchronised AND nothing is waiting for the durable acknowledgement', () => {
    expect(d({}).save.label).toBe('Saved');
    expect(d({ pending: 1 }).save.label).toBe('Saving changes');
    expect(d({ synced: false, conn: 'syncing' }).save.label).not.toBe('Saved');
    expect(d({ conn: 'connecting', synced: false }).save.label).not.toBe('Saved');
    expect(d({ conn: 'authenticating', synced: false }).save.label).not.toBe('Saved');
    expect(d({ conn: 'connected', synced: false }).save.label).not.toBe('Saved'); // open socket, handshake not finished
  });

  it('covers every required state', () => {
    expect(d({ conn: 'connecting', synced: false }).connection.label).toBe('Connecting');
    expect(d({ conn: 'syncing', synced: false }).connection.label).toBe('Synchronizing');
    expect(d({}).connection.label).toBe('Connected');
    expect(d({ pending: 2 }).save.label).toBe('Saving changes');
    expect(d({}).save.label).toBe('Saved');
    expect(d({ conn: 'offline', online: false, synced: false }).connection.label).toBe('Offline');
    expect(d({ conn: 'offline', online: false, synced: false, pending: 3 }).save.label).toBe('Offline, saved locally');
    expect(d({ conn: 'reconnecting', synced: false, attempt: 2 }).connection.label).toBe('Reconnecting');
    expect(d({ persistDegraded: true, pending: 1 }).save.label).toBe('Saving delayed');
    expect(d({ role: 'viewer' }).save.label).toBe('Read-only');
    expect(d({ role: 'commenter' }).save.label).toBe('Read-only');
    expect(d({ fatal: 'forbidden', conn: 'failed', synced: false }).connection.label).toBe('Access denied');
    expect(d({ fatal: 'session_expired', conn: 'failed', synced: false }).connection.label).toBe('Session expired');
    expect(d({ fatal: 'not_found', conn: 'failed', synced: false }).connection.label).toBe('Board unavailable');
  });

  it('degraded persistence is never hidden behind "Saved"', () => {
    expect(d({ persistDegraded: true }).save.label).toBe('Saving delayed');
  });

  it('pending work while disconnected is reported as saved locally, not as saved', () => {
    const s = d({ conn: 'reconnecting', synced: false, pending: 4 });
    expect(s.save.label).toBe('Offline, saved locally');
    expect(s.save.detail).toMatch(/4 changes/);
  });
});
