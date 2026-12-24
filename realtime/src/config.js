import {
  baseShape,
  bool,
  buildEnvSchema,
  dbShape,
  getDbConfig,
  int,
  loadRootEnv,
  optionalBool,
  optionalString,
  parseConfig,
  parseOrigins,
  secret,
  sharedUrlDefaults,
  stringWithDefault,
} from '@mirro/shared/config';

const MiB = 1024 * 1024;

const schema = buildEnvSchema(
  {
    ...baseShape,
    ...dbShape,
    REALTIME_PORT: int(5001, { min: 1, max: 65535 }),
    // Optional bind address. Unset = all interfaces (local development). The single-port launcher sets 127.0.0.1 so the service is private.
    REALTIME_HOST: optionalString(),
    CORS_ORIGIN: stringWithDefault(sharedUrlDefaults.corsOrigin),
    // Limit for control messages and for anything sent BEFORE authentication.
    REALTIME_MAX_PAYLOAD_BYTES: int(65536, { min: 1024, max: 64 * MiB }),
    // Limit for synchronisation messages after authentication (a reconnecting client may upload a large offline diff).
    REALTIME_MAX_SYNC_BYTES: int(8 * MiB, { min: 1024, max: 128 * MiB }),
    REALTIME_MAX_MSGS_PER_SEC: int(200, { min: 1, max: 10000 }),
    REALTIME_HEARTBEAT_MS: int(25000, { min: 100, max: 120000 }),
    REALTIME_AUTH_TIMEOUT_MS: int(5000, { min: 50, max: 60000 }),
    REALTIME_DEV_ENABLED: optionalBool(),
    DB_PROBE_TIMEOUT_MS: int(1500, { min: 100, max: 10000 }),
    JWT_SECRET: secret(),
    INTERNAL_SECRET: secret(),
    EVAL_ENABLED: bool(false),
    // Permissions
    REALTIME_ROLE_SWEEP_MS: int(10000, { min: 20, max: 600000 }),
    REALTIME_ROLE_FRESH_MS: int(15000, { min: 0, max: 600000 }),
    // Rooms
    REALTIME_ROOM_IDLE_MS: int(60000, { min: 10, max: 3600000 }),
    REALTIME_ROOM_RETRY_MS: int(5000, { min: 10, max: 600000 }),
    // Durable persistence
    REALTIME_FLUSH_MS: int(100, { min: 1, max: 5000 }),
    REALTIME_FLUSH_BYTES: int(65536, { min: 1, max: 64 * MiB }),
    REALTIME_RETRY_MIN_MS: int(200, { min: 1, max: 60000 }),
    REALTIME_RETRY_MAX_MS: int(5000, { min: 1, max: 600000 }),
    REALTIME_MAX_PENDING_BYTES: int(50 * MiB, { min: 1024, max: 1024 * MiB }),
    // Internal board gateway (used by the Express API and, later, the AI worker)
    REALTIME_INTERNAL_COMMIT_TIMEOUT_MS: int(10000, { min: 10, max: 120000 }),
    // Snapshot compaction. Disabled in Phase 2A: the replay-from-database logic exists and is tested, but automatic
    // compaction is switched on in the history phase.
    REALTIME_COMPACTION_ENABLED: bool(true),
    REALTIME_AUTO_VERSION_INTERVAL_MS: int(10 * 60_000, { min: 0, max: 24 * 3_600_000 }),
    REALTIME_SLOT_LIMIT_MS: int(5000, { min: 50, max: 120000 }),
    REALTIME_COMPACT_ROWS: int(200, { min: 2, max: 100000 }),
    REALTIME_COMPACT_BYTES: int(2 * MiB, { min: 1024, max: 1024 * MiB }),
    REALTIME_COMPACT_IDLE_MS: int(60000, { min: 10, max: 3600000 }),
    REALTIME_SHUTDOWN_FLUSH_MS: int(20000, { min: 100, max: 120000 }),
  },
  { requiredInProduction: ['JWT_SECRET', 'INTERNAL_SECRET'] },
);

export function parseRealtimeConfig(env = process.env) {
  const e = parseConfig(schema, env, 'realtime');
  return {
    env: e.NODE_ENV,
    port: e.REALTIME_PORT,
    host: e.REALTIME_HOST ?? null,
    corsOrigins: parseOrigins(e.CORS_ORIGIN),
    maxPayloadBytes: e.REALTIME_MAX_PAYLOAD_BYTES,
    maxSyncBytes: e.REALTIME_MAX_SYNC_BYTES,
    maxMessagesPerSecond: e.REALTIME_MAX_MSGS_PER_SEC,
    heartbeatMs: e.REALTIME_HEARTBEAT_MS,
    authTimeoutMs: e.REALTIME_AUTH_TIMEOUT_MS,
    // The connectivity echo is a development aid: on by default in development, off in production unless forced on.
    devEnabled: e.REALTIME_DEV_ENABLED ?? e.NODE_ENV !== 'production',
    dbProbeTimeoutMs: e.DB_PROBE_TIMEOUT_MS,
    jwtSecret: e.JWT_SECRET,
    internalSecret: e.INTERNAL_SECRET,
    internalCommitTimeoutMs: e.REALTIME_INTERNAL_COMMIT_TIMEOUT_MS,
    evalEnabled: e.EVAL_ENABLED,
    roleSweepMs: e.REALTIME_ROLE_SWEEP_MS,
    roleFreshMs: e.REALTIME_ROLE_FRESH_MS,
    roomIdleMs: e.REALTIME_ROOM_IDLE_MS,
    roomRetryMs: e.REALTIME_ROOM_RETRY_MS,
    persist: {
      flushMs: e.REALTIME_FLUSH_MS,
      flushBytes: e.REALTIME_FLUSH_BYTES,
      retryMinMs: e.REALTIME_RETRY_MIN_MS,
      retryMaxMs: e.REALTIME_RETRY_MAX_MS,
      maxPendingBytes: e.REALTIME_MAX_PENDING_BYTES,
      compactEnabled: e.REALTIME_COMPACTION_ENABLED,
      autoVersionIntervalMs: e.REALTIME_AUTO_VERSION_INTERVAL_MS,
      compactRows: e.REALTIME_COMPACT_ROWS,
      compactBytes: e.REALTIME_COMPACT_BYTES,
      compactIdleMs: e.REALTIME_COMPACT_IDLE_MS,
    },
    slotLimitMs: e.REALTIME_SLOT_LIMIT_MS,
    shutdownFlushMs: e.REALTIME_SHUTDOWN_FLUSH_MS,
    db: getDbConfig(e),
  };
}

export function loadRealtimeConfig() {
  loadRootEnv();
  return parseRealtimeConfig(process.env);
}
