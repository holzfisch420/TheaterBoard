// Dauerhafte Sicherung in Postgres (z.B. kostenlose Render-Datenbank).
// Der Server arbeitet weiterhin mit lokalen Dateien; diese Sicherung schreibt jede
// Änderung zusätzlich in die Datenbank und stellt beim Start alles wieder her.
// So überleben Sounds Neustarts auf Hostern ohne festen Speicher.
import pg from 'pg';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';

export async function createBackup(url, { soundDir, dbFile }) {
  const needsSsl = /render\.com|sslmode=require/.test(url) || process.env.PGSSL === '1';
  const pool = new pg.Pool({
    connectionString: url,
    max: 3,
    ssl: needsSsl ? { rejectUnauthorized: false } : undefined,
    connectionTimeoutMillis: 15000,
  });
  pool.on('error', (err) => console.error('Postgres-Verbindung:', err.message));

  await pool.query(`
    CREATE TABLE IF NOT EXISTS tb_state (id int PRIMARY KEY, json text NOT NULL, updated_at timestamptz DEFAULT now());
    CREATE TABLE IF NOT EXISTS tb_files (name text PRIMARY KEY, data bytea NOT NULL, created_at timestamptz DEFAULT now());
  `);

  // ---- Wiederherstellen ----
  fs.mkdirSync(soundDir, { recursive: true });
  const st = await pool.query('SELECT json FROM tb_state WHERE id = 1');
  if (st.rows[0]) await fsp.writeFile(dbFile, st.rows[0].json);
  const names = (await pool.query('SELECT name FROM tb_files')).rows.map((r) => r.name);
  let restored = 0;
  for (const name of names) {
    const target = path.join(soundDir, path.basename(name));
    if (fs.existsSync(target)) continue;
    const r = await pool.query('SELECT data FROM tb_files WHERE name = $1', [name]);
    if (r.rows[0]) { await fsp.writeFile(target, r.rows[0].data); restored++; }
  }
  console.log(`Postgres-Sicherung aktiv: ${names.length} Dateien (${restored} wiederhergestellt), Zustand ${st.rows[0] ? 'geladen' : 'leer'}.`);

  let failed = false;
  const guard = async (what, fn) => {
    try { await fn(); failed = false; } catch (err) {
      failed = true;
      console.error(`Sicherung fehlgeschlagen (${what}):`, err.message);
      throw err;
    }
  };

  return {
    get failed() { return failed; },
    saveState: (json) => guard('Zustand', () => pool.query(
      'INSERT INTO tb_state (id, json, updated_at) VALUES (1, $1, now()) ON CONFLICT (id) DO UPDATE SET json = EXCLUDED.json, updated_at = now()',
      [json],
    )),
    putFile: (name, filePath) => guard('Datei', async () => {
      const data = await fsp.readFile(filePath);
      await pool.query('INSERT INTO tb_files (name, data) VALUES ($1, $2) ON CONFLICT (name) DO UPDATE SET data = EXCLUDED.data', [name, data]);
    }),
    deleteFile: (name) => guard('Löschen', () => pool.query('DELETE FROM tb_files WHERE name = $1', [name])),
    close: () => pool.end(),
  };
}
