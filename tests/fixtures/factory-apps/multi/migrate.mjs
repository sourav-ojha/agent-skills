// Migration (runs as the database owner, DATABASE_URL = {postgres.owner_url}). Idempotent: safe to run twice on the same database.
// notes is tenant-scoped by row-level security: the runtime role (app_user, not the owner) only sees and writes rows whose tenant
// equals the transaction's app.tenant setting. The owner is not subject to the policy (no FORCE), so the seed can write every tenant.
import pg from 'pg';

const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
await client.connect();
try {
  await client.query('BEGIN');
  await client.query(`CREATE TABLE IF NOT EXISTS notes (
    id bigserial PRIMARY KEY,
    tenant text NOT NULL,
    body text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
  )`);
  // rls:begin
  await client.query('ALTER TABLE notes ENABLE ROW LEVEL SECURITY');
  await client.query('DROP POLICY IF EXISTS notes_tenant ON notes');
  await client.query(`CREATE POLICY notes_tenant ON notes
    USING (tenant = current_setting('app.tenant', true))
    WITH CHECK (tenant = current_setting('app.tenant', true))`);
  // rls:end
  await client.query('COMMIT');
  console.log('migrate: ok');
} catch (e) {
  await client.query('ROLLBACK').catch(() => {});
  console.error(`migrate: ${e.message}`);
  process.exitCode = 1;
} finally {
  await client.end();
}
