// Dateiablage: mit SUPABASE_SECRET_KEY ein privater Supabase-Bucket, sonst der Ordner DATA_DIR/uploads.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import express from 'express';
import { DATA_DIR } from './db.js';

const KEY = process.env.SUPABASE_SECRET_KEY || '';
const BUCKET = 'immo';
// Projekt-Kennung steckt in der Datenbank-Adresse: postgres.<ref>:… bzw. @db.<ref>.supabase.co
const ref = /\/\/postgres\.([a-z0-9]+):|@db\.([a-z0-9]+)\.supabase\.co/.exec(process.env.DATABASE_URL || '');
const BASE = process.env.SUPABASE_URL?.replace(/\/+$/, '') || (ref ? `https://${ref[1] || ref[2]}.supabase.co` : '');
if (KEY && !BASE) throw new Error('SUPABASE_URL fehlt (aus DATABASE_URL nicht ableitbar)');

export const remote = Boolean(KEY);
const LOCAL_DIR = path.join(DATA_DIR, 'uploads');
// Uploads landen zuerst hier; lokal ist das schon der endgültige Ort
export const UPLOAD_DIR = remote ? path.join(os.tmpdir(), 'immo-uploads') : LOCAL_DIR;
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

const call = (url, opts = {}) => fetch(`${BASE}/storage/v1${url}`, {
  ...opts, headers: { apikey: KEY, Authorization: `Bearer ${KEY}`, ...opts.headers },
});
const check = async (res, what) => {
  if (!res.ok) {
    const err = new Error(`Supabase Storage: ${what} fehlgeschlagen (${res.status}): ${(await res.text()).slice(0, 300)}`);
    err.userMessage = `Dateispeicher: ${what} fehlgeschlagen (${res.status})`;
    throw err;
  }
  return res;
};
const objectUrl = (name) => `/object/${BUCKET}/${encodeURIComponent(name)}`;

let bucket = null;
function ensureBucket() {
  bucket ??= (async () => {
    if ((await call(`/bucket/${BUCKET}`)).ok) return;
    await check(await call('/bucket', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: BUCKET, name: BUCKET, public: false }),
    }), 'Bucket anlegen');
  })().catch((err) => { bucket = null; throw err; });
  return bucket;
}

// Dateien aus UPLOAD_DIR dauerhaft ablegen – alle oder keine
export async function store(files) {
  if (!remote) return;
  const done = [];
  try {
    await ensureBucket();
    for (const f of files) {
      await check(await call(objectUrl(f.filename), {
        method: 'POST', headers: { 'Content-Type': f.mimetype }, body: await fs.openAsBlob(f.path, { type: f.mimetype }),
      }), 'Upload');
      done.push(f.filename);
    }
  } catch (err) {
    await remove(done);
    throw err;
  } finally {
    for (const f of files) fs.rm(f.path, { force: true }, () => {});
  }
}

export async function read(name) {
  if (!remote) return fs.promises.readFile(path.join(LOCAL_DIR, name));
  return Buffer.from(await (await check(await call(objectUrl(name)), 'Lesen')).arrayBuffer());
}

// Fehler nur protokollieren: der Datenbankeintrag ist dann schon weg
export async function remove(names) {
  if (!names.length) return;
  try {
    if (!remote) await Promise.all(names.map((n) => fs.promises.rm(path.join(LOCAL_DIR, n), { force: true })));
    else {
      await check(await call(`/object/${BUCKET}`, {
        method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ prefixes: names }),
      }), 'Löschen');
    }
  } catch (err) { console.error(err.message); }
}

async function serveRemote(req, res, next) {
  if (req.method !== 'GET' && req.method !== 'HEAD') return next();
  const name = req.path.slice(1);
  if (!/^[\w.-]+$/.test(name)) return res.status(404).end();
  try {
    const up = await call(objectUrl(name), { headers: req.headers.range ? { Range: req.headers.range } : {} });
    if (up.status === 400 || up.status === 404) { await up.body?.cancel(); return res.status(404).end(); }
    if (up.status !== 416) await check(up, 'Lesen');
    res.status(up.status);
    for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges']) if (up.headers.get(h)) res.set(h, up.headers.get(h));
    res.set({ 'Cache-Control': 'private, max-age=604800', 'X-Content-Type-Options': 'nosniff' });
    if (req.method === 'HEAD') { await up.body?.cancel(); return res.end(); }
    await pipeline(Readable.fromWeb(up.body), res);
  } catch (err) {
    if (err.code === 'ERR_STREAM_PREMATURE_CLOSE') return; // Browser hat abgebrochen
    if (res.headersSent) res.destroy(); else next(err);
  }
}
export const serve = remote ? serveRemote : express.static(LOCAL_DIR, { maxAge: '7d', index: false });
