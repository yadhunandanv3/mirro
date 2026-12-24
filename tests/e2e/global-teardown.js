import { createPool } from '@mirro/shared/db';
import { TEST_DB, testDbConfig } from '../helpers/api.js';

/** Remove only the users (and their workspaces) created by this e2e run, inside mirro_test_db. */
export default async function globalTeardown() {
  const db = testDbConfig();
  if (db.database !== TEST_DB) return;
  const pool = createPool({ ...db, poolSize: 2 });
  try {
    const [users] = await pool.query('SELECT id FROM users WHERE email LIKE ?', [`%@e2e-${process.env.MIRRO_E2E_RUN}.test.mirro.invalid`]);
    const ids = users.map((u) => u.id);
    if (ids.length) {
      await pool.query('DELETE FROM workspaces WHERE owner_id IN (?)', [ids]);
      await pool.query('DELETE FROM users WHERE id IN (?)', [ids]);
    }
  } finally {
    await pool.end();
  }
}
