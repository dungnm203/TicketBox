import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from 'pg';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_ENV_PATH = path.resolve(__dirname, '../../../.env');
const MIGRATIONS_DIR = path.resolve(__dirname, '../../../database/migrations');

function loadRootEnv(): void {
  try {
    process.loadEnvFile(ROOT_ENV_PATH);
  } catch {
    // Bỏ qua nếu chưa có file .env (dùng biến môi trường từ shell)
  }
}

interface MigrationPair {
  version: string;
  upFile: string;
  downFile: string;
}

function getDirectDatabaseUrl(): string {
  const url = process.env.DATABASE_DIRECT_URL ?? process.env.DATABASE_URL;
  if (!url) {
    throw new Error(
      'Thiếu DATABASE_DIRECT_URL (hoặc DATABASE_URL). Copy .env.example sang .env hoặc set biến môi trường.',
    );
  }
  return url;
}

async function discoverMigrations(): Promise<MigrationPair[]> {
  const entries = await readdir(MIGRATIONS_DIR);
  const upFiles = entries.filter((f) => f.endsWith('.up.sql')).sort();

  return upFiles.map((upFile) => {
    const version = upFile.slice(0, -'.up.sql'.length);
    const downFile = `${version}.down.sql`;
    if (!entries.includes(downFile)) {
      throw new Error(`Thiếu file rollback ${downFile} cho migration ${upFile}`);
    }
    return {
      version,
      upFile: path.join(MIGRATIONS_DIR, upFile),
      downFile: path.join(MIGRATIONS_DIR, downFile),
    };
  });
}

function sha256(content: string): string {
  return createHash('sha256').update(content).digest('hex');
}

async function ensureMigrationsTable(client: Client): Promise<void> {
  await client.query(`
    CREATE TABLE IF NOT EXISTS schema_migration (
      schema_migration_version TEXT PRIMARY KEY,
      schema_migration_checksum TEXT NOT NULL,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);
}

async function runUp(client: Client): Promise<void> {
  await ensureMigrationsTable(client);
  const migrations = await discoverMigrations();
  const appliedResult = await client.query<{
    schema_migration_version: string;
    schema_migration_checksum: string;
  }>('SELECT schema_migration_version, schema_migration_checksum FROM schema_migration');

  const appliedMap = new Map(
    appliedResult.rows.map((r) => [r.schema_migration_version, r.schema_migration_checksum]),
  );

  let appliedCount = 0;

  for (const m of migrations) {
    const sql = await readFile(m.upFile, 'utf8');
    const checksum = sha256(sql);
    const existingChecksum = appliedMap.get(m.version);

    if (existingChecksum) {
      if (existingChecksum !== checksum) {
        throw new Error(
          `Checksum mismatch cho migration đã áp dụng: ${m.version}. Không sửa migration cũ; hãy tạo migration mới.`,
        );
      }
      continue;
    }

    console.log(`[migrate up] Applying ${m.version}...`);
    await client.query('BEGIN');
    try {
      await client.query(sql);
      await client.query(
        'INSERT INTO schema_migration (schema_migration_version, schema_migration_checksum) VALUES ($1, $2)',
        [m.version, checksum],
      );
      await client.query('COMMIT');
      appliedCount += 1;
      console.log(`[migrate up] Applied ${m.version} OK.`);
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    }
  }

  if (appliedCount === 0) {
    console.log('[migrate up] Schema đã cập nhật, không có migration mới.');
  }
}

async function runDown(client: Client): Promise<void> {
  await ensureMigrationsTable(client);
  const migrations = await discoverMigrations();
  const byVersion = new Map(migrations.map((m) => [m.version, m]));

  const latest = await client.query<{ schema_migration_version: string }>(
    'SELECT schema_migration_version FROM schema_migration ORDER BY schema_migration_version DESC LIMIT 1',
  );

  const row = latest.rows[0];
  if (!row) {
    console.log('[migrate down] Chưa có migration nào để rollback.');
    return;
  }

  const pair = byVersion.get(row.schema_migration_version);
  if (!pair) {
    throw new Error(`Không tìm thấy file down cho version ${row.schema_migration_version}`);
  }

  const sql = await readFile(pair.downFile, 'utf8');
  console.log(`[migrate down] Rolling back ${pair.version}...`);
  await client.query('BEGIN');
  try {
    await client.query(sql);
    await client.query('DELETE FROM schema_migration WHERE schema_migration_version = $1', [
      pair.version,
    ]);
    await client.query('COMMIT');
    console.log(`[migrate down] Rolled back ${pair.version} OK.`);
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  }
}

async function runStatus(client: Client): Promise<void> {
  await ensureMigrationsTable(client);
  const migrations = await discoverMigrations();
  const appliedResult = await client.query<{
    schema_migration_version: string;
    applied_at: Date;
  }>('SELECT schema_migration_version, applied_at FROM schema_migration ORDER BY schema_migration_version');

  const appliedMap = new Map(
    appliedResult.rows.map((r) => [r.schema_migration_version, r.applied_at]),
  );

  for (const m of migrations) {
    const appliedAt = appliedMap.get(m.version);
    const status = appliedAt ? `APPLIED (${appliedAt.toISOString()})` : 'PENDING';
    console.log(`${m.version}  ->  ${status}`);
  }
}

async function main(): Promise<void> {
  loadRootEnv();
  const command = process.argv[2] ?? 'up';
  const client = new Client({ connectionString: getDirectDatabaseUrl() });
  await client.connect();

  try {
    if (command === 'up') {
      await runUp(client);
    } else if (command === 'down') {
      await runDown(client);
    } else if (command === 'status') {
      await runStatus(client);
    } else {
      throw new Error(`Unknown command "${command}". Use: up | down | status`);
    }
  } finally {
    await client.end();
  }
}

main().catch((err) => {
  console.error('[migrate] Failed:', err);
  process.exit(1);
});
