// Seed (runs as the database owner before the processes start): known notes for two tenants. The database is re-cloned from the
// migrated template before every scenario run, so this starts from empty tables; it still clears them so it can run twice.
import pg from 'pg';

export const SEED = Object.freeze({
  acme: ['acme welcome note', 'acme roadmap note'],
  globex: ['globex private plan'],
});

const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
await client.connect();
try {
  await client.query('BEGIN');
  await client.query('DELETE FROM notes');
  for (const [tenant, bodies] of Object.entries(SEED)) {
    for (const body of bodies) await client.query('INSERT INTO notes (tenant, body) VALUES ($1, $2)', [tenant, body]);
  }
  await client.query('COMMIT');
  console.log('seed: ok');
} catch (e) {
  await client.query('ROLLBACK').catch(() => {});
  console.error(`seed: ${e.message}`);
  process.exitCode = 1;
} finally {
  await client.end();
}
