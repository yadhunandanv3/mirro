import { can } from '@mirro/shared/roles';

/**
 * Turns the provider's raw status into what the user sees. Two independent indicators:
 *   connection: is there a working link to the server?   save: is my work safe?
 * "Saved" is shown ONLY when the handshake finished, no local change is waiting for the server's durable
 * acknowledgement and no change was refused by the server. An open WebSocket alone never shows "Saved".
 */
export function deriveStatus(s, { localReady = true } = {}) {
  const writer = can(s.role, 'object.write');

  if (s.fatal) {
    const map = {
      session_expired: ['Session expired', 'Your session ended. Sign in again to keep working.'],
      forbidden: ['Access denied', 'You no longer have access to this board.'],
      not_found: ['Board unavailable', 'This board was deleted or is no longer available.'],
      too_large: ['Too large to sync', 'The offline changes are too large to send in one piece.'],
      unreachable: ['Disconnected', 'The server keeps refusing the connection.'],
    };
    const [label, detail] = map[s.fatal] ?? ['Disconnected', ''];
    return { connection: { key: s.fatal, label, tone: 'error', detail }, save: { key: 'stopped', label: s.pending ? `${s.pending} unsaved` : 'Not saving', tone: 'error' } };
  }

  let connection;
  if (s.conn === 'offline' || !s.online) connection = { key: 'offline', label: 'Offline', tone: 'warn' };
  else if (s.conn === 'reconnecting') connection = { key: 'reconnecting', label: 'Reconnecting', tone: 'warn' };
  else if (s.conn === 'connecting' || s.conn === 'authenticating' || (s.conn === 'idle' && !localReady)) connection = { key: 'connecting', label: 'Connecting', tone: 'neutral' };
  else if (s.conn === 'syncing') connection = { key: 'synchronizing', label: 'Synchronizing', tone: 'neutral' };
  else if (s.conn === 'connected' && s.synced) connection = { key: 'connected', label: 'Connected', tone: 'ok' };
  else connection = { key: 'connecting', label: 'Connecting', tone: 'neutral' };

  const linked = s.conn === 'connected' && s.synced;
  let save;
  if (!linked) {
    if (s.pending > 0) save = { key: 'offline-saved-locally', label: 'Offline, saved locally', tone: 'warn', detail: `${s.pending} change${s.pending === 1 ? '' : 's'} saved on this device, not yet on the server` };
    else save = { key: 'waiting', label: writer || s.role === null ? 'Not synced yet' : 'Read-only', tone: 'neutral' };
  } else if (s.pending > 0) {
    save = s.persistDegraded
      ? { key: 'delayed', label: 'Saving delayed', tone: 'warn', detail: 'The server cannot reach its database right now. Your changes are kept and will be saved automatically.' }
      : { key: 'saving', label: 'Saving changes', tone: 'neutral' };
  } else if (s.persistDegraded) {
    save = { key: 'delayed', label: 'Saving delayed', tone: 'warn', detail: 'The server cannot reach its database right now.' };
  } else if (!writer) {
    save = { key: 'read-only', label: 'Read-only', tone: 'neutral', detail: 'You can view this board but not change it.' };
  } else if (s.rejected > 0) {
    // Nothing is waiting any more, but the server REFUSED some changes (they are kept on this device): that is not "Saved".
    save = { key: 'rejected', label: 'Not saved', tone: 'error', detail: `${s.rejected} change${s.rejected === 1 ? ' was' : 's were'} refused by the server and ${s.rejected === 1 ? 'is' : 'are'} kept on this device only.` };
  } else {
    save = { key: 'saved', label: 'Saved', tone: 'ok' };
  }
  return { connection, save };
}
