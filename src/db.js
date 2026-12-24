// Datenbank: mit DATABASE_URL Postgres (z. B. Supabase), sonst eine lokale SQLite-Datei.
// Das SQL muss in beiden laufen: Platzhalter "?", "user" in Anführungszeichen, Zeitstempel über now().
import fs from 'node:fs';
import path from 'node:path';

const URL_ = process.env.DATABASE_URL || '';
export const DATA_DIR = process.env.DATA_DIR || path.resolve('data');

// Zeitstempel als Text in UTC, "2026-01-31 12:00:00"
export const now = () => new Date().toISOString().slice(0, 19).replace('T', ' ');

const schema = ({ id, num, time }) => `
CREATE TABLE IF NOT EXISTS properties (
  id ${id},
  title TEXT NOT NULL,
  address TEXT, city TEXT, type TEXT,
  price ${num}, living_area ${num}, plot_area ${num}, rooms ${num}, units ${num},
  year_built ${num}, rent_yearly ${num}, hausgeld ${num},
  energy_class TEXT, source TEXT, link TEXT, contact TEXT, notes TEXT,
  status TEXT NOT NULL DEFAULT 'eingang',
  created_by TEXT, created_at TEXT NOT NULL DEFAULT (${time}),
  updated_at TEXT NOT NULL DEFAULT (${time}),
  ai_status TEXT, ai_error TEXT, ai_analysis TEXT, ai_at TEXT
);

CREATE TABLE IF NOT EXISTS files (
  id ${id},
  property_id INTEGER NOT NULL REFERENCES properties(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,              -- 'expose' | 'image' | 'doc'
  stored_name TEXT NOT NULL, original_name TEXT, mime TEXT, size INTEGER,
  is_cover INTEGER NOT NULL DEFAULT 0,
  uploaded_by TEXT, created_at TEXT NOT NULL DEFAULT (${time})
);

CREATE TABLE IF NOT EXISTS ratings (
  property_id INTEGER NOT NULL REFERENCES properties(id) ON DELETE CASCADE,
  "user" TEXT NOT NULL,
  scores TEXT NOT NULL DEFAULT '{}', -- JSON {kriterium: 1..5}
  verdict TEXT,                      -- 'ja' | 'vielleicht' | 'nein'
  comment TEXT,
  updated_at TEXT NOT NULL DEFAULT (${time}),
  PRIMARY KEY (property_id, "user")
);

CREATE TABLE IF NOT EXISTS activity (
  id ${id},
  property_id INTEGER NOT NULL REFERENCES properties(id) ON DELETE CASCADE,
  "user" TEXT, type TEXT NOT NULL,   -- 'status' | 'comment' | 'upload' | 'created' | 'ai'
  text TEXT, created_at TEXT NOT NULL DEFAULT (${time})
);
`;

async function openPostgres() {
  const { default: pg } = await import('pg');
  const local = /@(localhost|127\.0\.0\.1)[:/]/.test(URL_);
  const pool = new pg.Pool({
    connectionString: URL_,
    // Verschlüsselt, aber ohne Zertifikatsprüfung: Supabase nutzt eine eigene Zertifizierungsstelle.
    ssl: local ? false : { rejectUnauthorized: false },
    max: 5,
    connectionTimeoutMillis: 10000,
  });
  pool.on('error', (err) => console.error('Datenbankverbindung unterbrochen:', err.message));
  const query = async (sql, params) => {
    let i = 0;
    return (await pool.query(sql.replace(/\?/g, () => `$${++i}`), params)).rows;
  };
  try {
    await pool.query(schema({
      id: 'INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY',
      num: 'DOUBLE PRECISION',
      time: "to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
    }) + ['properties', 'files', 'ratings', 'activity']
      // Ohne Row Level Security wären die Tabellen über die öffentliche Supabase-API lesbar.
      .map((t) => `ALTER TABLE ${t} ENABLE ROW LEVEL SECURITY;`).join('\n'));
  } catch (err) {
    await pool.end();
    throw err;
  }
  return query;
}

async function openSqlite() {
  const { DatabaseSync } = await import('node:sqlite');
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const db = new DatabaseSync(path.join(DATA_DIR, 'immo.db'));
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
  db.exec(schema({ id: 'INTEGER PRIMARY KEY AUTOINCREMENT', num: 'REAL', time: "datetime('now')" }));
  return async (sql, params) => db.prepare(sql).all(...params);
}

// Verbindung beim ersten Zugriff; nach einem Fehler (z. B. pausiertes Supabase-Projekt) wird neu versucht.
let opening = null;
export function ready() {
  opening ??= (async () => {
    const query = await (URL_ ? openPostgres() : openSqlite());
    // Hängengebliebene Analysen nach Neustart zurücksetzen
    await query("UPDATE properties SET ai_status = 'error', ai_error = 'Analyse durch Neustart unterbrochen' WHERE ai_status = 'running'", []);
    return query;
  })().catch((err) => { opening = null; throw err; });
  return opening;
}

export const all = async (sql, ...params) => (await ready())(sql, params);
export const get = async (sql, ...params) => (await all(sql, ...params))[0];

export async function logActivity(propertyId, user, type, text) {
  await all('INSERT INTO activity (property_id, "user", type, text, created_at) VALUES (?, ?, ?, ?, ?)', propertyId, user ?? null, type, text ?? null, now());
}
