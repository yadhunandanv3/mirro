import mysql from 'mysql2/promise';

/** Create a mysql2 pool from the normalised settings returned by getDbConfig(). */
export function createPool(db) {
  const pool = mysql.createPool({
    host: db.host,
    port: db.port,
    user: db.user,
    password: db.password,
    database: db.database,
    ssl: db.ssl,
    serverPublicKey: db.serverPublicKey,
    waitForConnections: true,
    connectionLimit: db.poolSize,
    queueLimit: 0,
    connectTimeout: 5000,
    charset: 'utf8mb4',
    timezone: 'Z',
    supportBigNumbers: true,
  });
  // Every timestamp in Mirro is UTC. Pin the session time zone so CURRENT_TIMESTAMP defaults match the Date
  // values mysql2 sends and receives, whatever time zone the MySQL server itself uses.
  pool.on('connection', (connection) => {
    connection.query("SET time_zone = '+00:00'");
  });
  return pool;
}

/** Run a parameterized statement (prepared). Always pass values through `params`, never string concatenation. */
export async function query(poolOrConn, sql, params = []) {
  const [rows] = await poolOrConn.execute(sql, params);
  return rows;
}

export async function queryOne(poolOrConn, sql, params = []) {
  const rows = await query(poolOrConn, sql, params);
  return rows[0] ?? null;
}

/** Run `fn(conn)` inside a transaction. Commits on success, rolls back and rethrows on error. */
export async function withTransaction(pool, fn) {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const result = await fn(conn);
    await conn.commit();
    return result;
  } catch (err) {
    try {
      await conn.rollback();
    } catch {
      // The original error is more useful than a rollback failure.
    }
    throw err;
  } finally {
    conn.release();
  }
}

/** Short machine-readable reason for a failure. Never includes hosts, SQL or credentials. */
export function errorCode(err) {
  return err?.code || err?.cause?.code || (err?.name === 'TimeoutError' ? 'TIMEOUT' : err?.name) || 'UNKNOWN';
}

/**
 * Check database connectivity. Returns { status: 'up'|'down', latencyMs, error? }.
 * `pool` may be null when the database is not configured.
 */
export async function pingDatabase(pool, timeoutMs = 1500) {
  if (!pool) return { status: 'down', latencyMs: 0, error: 'NOT_CONFIGURED' };
  const started = performance.now();
  let timer;
  try {
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(Object.assign(new Error('timeout'), { code: 'TIMEOUT' })), timeoutMs);
    });
    await Promise.race([pool.query('SELECT 1'), timeout]);
    return { status: 'up', latencyMs: Math.round(performance.now() - started) };
  } catch (err) {
    return { status: 'down', latencyMs: Math.round(performance.now() - started), error: errorCode(err) };
  } finally {
    clearTimeout(timer);
  }
}

export async function closePool(pool) {
  if (pool) await pool.end();
}
