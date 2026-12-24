import { runMigrations } from '../../database/lib/runner.js';
import { dbAvailable, testDbConfig } from '../helpers/api.js';

export default async function globalSetup() {
  if (!(await dbAvailable())) {
    throw new Error('End-to-end tests need MySQL. Set DB_USER and DB_PASSWORD in .env (they run against the separate database mirro_test_db).');
  }
  await runMigrations({ db: testDbConfig() });
}
