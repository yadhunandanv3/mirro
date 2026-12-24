/**
 * WebSocket protocol constants (architecture section 9).
 * Phase 0 implements only the restricted development connectivity test (dev.ping / dev.pong).
 * The authenticated sync protocol arrives in Phase 2.
 */

/** First byte of every binary frame. */
export const WS_BINARY_TAG = Object.freeze({
  SYNC: 0x00,
  AWARENESS: 0x01,
  CLIENT_UPDATE: 0x02,
});

export const WS_CLOSE = Object.freeze({
  SERVER_RESTARTING: 1012,
  UNAUTHENTICATED: 4401,
  FORBIDDEN: 4403,
  BOARD_NOT_FOUND: 4404,
  AUTH_TIMEOUT: 4408,
  TOO_LARGE: 4413,
  RATE_LIMITED: 4429,
  ROOM_UNAVAILABLE: 4500,
});

/** Text (JSON) control message types. */
export const WS_MSG = Object.freeze({
  DEV_PING: 'dev.ping',
  DEV_PONG: 'dev.pong',
  ERROR: 'error',
  // Reserved for Phase 2:
  AUTH: 'auth',
  REAUTH: 'reauth',
  REAUTHED: 'reauthed',
  READY: 'ready',
  ACK: 'ack',
  SYNCED: 'synced',
  DENIED: 'denied',
  ROLE: 'role',
  STATUS: 'status',
  RESTORED: 'restored',
});

export const WS_PATH = '/ws';
