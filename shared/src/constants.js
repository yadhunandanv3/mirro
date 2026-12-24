export const APP_NAME = 'Mirro';

export const SERVICE_NAMES = Object.freeze({
  CLIENT: 'client',
  SERVER: 'server',
  REALTIME: 'realtime',
  WORKER: 'worker',
});

export const DEFAULT_PORTS = Object.freeze({
  client: 5173,
  server: 5000,
  realtime: 5001,
  worker: 5002,
});

/** Canvas object types accepted by the evaluation contract. */
export const OBJECT_TYPES = Object.freeze(['sticky', 'rect', 'ellipse', 'text', 'connector', 'frame']);

/** Default geometry per object type, used when a request omits w/h. */
export const OBJECT_DEFAULTS = Object.freeze({
  sticky: { w: 180, h: 180 },
  rect: { w: 160, h: 100 },
  ellipse: { w: 160, h: 100 },
  text: { w: 200, h: 40 },
  connector: { w: 120, h: 0 },
  frame: { w: 400, h: 300 },
});

export const MAX_TEXT_LENGTH = 10000;

/** Board versions (Phase 7). `auto` is written during compaction (at most once per interval), `manual` by a person, `pre_restore` right before a restore. */
export const VERSION_KINDS = Object.freeze(['auto', 'manual', 'pre_restore']);
export const VERSION_RETENTION = Object.freeze({ auto: 20, manual: 50, pre_restore: 20 });
export const VERSION_NAME_MAX = 120;
