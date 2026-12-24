import express from 'express';
import multer from 'multer';
import crypto from 'node:crypto';
import path from 'node:path';
import { all, get, now, ready, logActivity } from './db.js';
import { UPLOAD_DIR, remote, store, remove, serve } from './storage.js';
import { STATUSES, STATUS_KEYS, CRITERIA, statusLabel } from './statuses.js';
import { aiEnabled, analyzeProperty } from './ai.js';

const PORT = Number(process.env.PORT) || 3000;
const USERS = (process.env.APP_USERS || 'Ich,Matthias').split(',').map((s) => s.trim()).filter(Boolean);
const PASSWORD = process.env.APP_PASSWORD || '';
const SECRET = process.env.APP_SECRET || crypto.createHash('sha256').update(`immo:${PASSWORD}`).digest('hex');

// Im Internet nie ohne Passwort starten – sonst wären alle Exposés öffentlich.
if (!PASSWORD && (process.env.NODE_ENV === 'production' || process.env.RENDER)) {
  console.error('APP_PASSWORD fehlt – die App startet online nicht ohne Passwort.');
  process.exit(1);
}

// Ohne Festplatte und ohne Supabase wären auf Render nach jedem Neustart alle Daten weg.
if (process.env.RENDER && !process.env.DATA_DIR && !(process.env.DATABASE_URL && remote)) {
  console.error('Kein dauerhafter Speicher: DATABASE_URL und SUPABASE_SECRET_KEY setzen (oder Festplatte + DATA_DIR).');
  process.exit(1);
}

const app = express();
// Express 4 fängt Fehler aus async-Handlern nicht selbst ab
const h = (fn) => (req, res, next) => fn(req, res, next).catch(next);
app.set('trust proxy', 1); // req.ip hinter dem Hosting-Proxy, nicht vom Client fälschbar
app.use(express.json({ limit: '1mb' }));

// ---------- Login (gemeinsames Passwort + Name) ----------
const sign = (name) => crypto.createHmac('sha256', SECRET).update(name).digest('hex');
const makeToken = (name) => `${Buffer.from(name).toString('base64url')}.${sign(name)}`;
function readUser(req) {
  const m = /(?:^|;\s*)immo_session=([^;]+)/.exec(req.headers.cookie || '');
  if (!m) return null;
  const [b64, sig] = m[1].split('.');
  if (!b64 || !sig) return null;
  const name = Buffer.from(b64, 'base64url').toString();
  const expected = sign(name);
  if (sig.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
  return USERS.includes(name) ? name : null;
}

// Bremse gegen Passwort-Raten: max. 20 Fehlversuche je IP in 15 Minuten
const LOGIN_WINDOW = 15 * 60 * 1000;
const LOGIN_MAX = 20;
const loginFails = new Map();
setInterval(() => {
  for (const [ip, f] of loginFails) if (f.until < Date.now()) loginFails.delete(ip);
}, LOGIN_WINDOW).unref();

// CORS offen, damit die native App die eingegebene Adresse prüfen kann
app.get('/healthz', (req, res) => res.set('Access-Control-Allow-Origin', '*').type('text').send('ok'));

app.get('/api/config', (req, res) => {
  res.json({ users: USERS, passwordRequired: Boolean(PASSWORD), user: readUser(req), statuses: STATUSES, criteria: CRITERIA, aiEnabled: aiEnabled() });
});

app.post('/api/login', (req, res) => {
  const input = String(req.body?.name || '').trim().toLowerCase();
  if (!input) return res.status(400).json({ error: 'Bitte Namen angeben' });
  const prev = loginFails.get(req.ip);
  const fails = prev && prev.until > Date.now() ? prev : { count: 0, until: Date.now() + LOGIN_WINDOW };
  if (fails.count >= LOGIN_MAX) return res.status(429).json({ error: 'Zu viele Fehlversuche – bitte in 15 Minuten erneut versuchen' });
  if (PASSWORD) {
    const a = Buffer.from(String(req.body?.password || ''));
    const b = Buffer.from(PASSWORD);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      fails.count += 1;
      loginFails.set(req.ip, fails);
      return res.status(401).json({ error: 'Falsches Passwort' });
    }
  }
  const name = USERS.find((u) => u.toLowerCase() === input);
  if (!name) return res.status(403).json({ error: `Unbekannter Name – möglich sind: ${USERS.join(', ')}` });
  loginFails.delete(req.ip);
  const secure = req.secure || req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
  res.setHeader('Set-Cookie', `immo_session=${makeToken(name)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=31536000${secure}`);
  res.json({ user: name });
});

app.post('/api/logout', (req, res) => {
  res.setHeader('Set-Cookie', 'immo_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0');
  res.json({ ok: true });
});

const requireUser = (req, res, next) => {
  req.user = readUser(req);
  if (!req.user) return res.status(401).json({ error: 'Nicht angemeldet' });
  next();
};
app.use('/api', requireUser, (req, res, next) => ready().then(() => next(), (err) => {
  console.error('Datenbank nicht erreichbar:', err.message);
  res.status(503).json({ error: err.code === '28P01'
    ? 'Das Datenbank-Passwort in DATABASE_URL ist falsch.'
    : 'Datenbank nicht erreichbar – falls das Supabase-Projekt pausiert ist, dort wieder starten.' });
}));
// Signierte, zeitlich begrenzte Datei-Links – für die native App, die PDFs im System-Viewer
// (ohne Session-Cookie) öffnet.
const FILE_LINK_TTL = 24 * 3600;
const fileSig = (name, exp) => crypto.createHmac('sha256', SECRET).update(`file:${name}:${exp}`).digest('hex');
function signedFileUrl(name) {
  const exp = Math.floor(Date.now() / 1000) + FILE_LINK_TTL;
  return `/files/${name}?exp=${exp}&sig=${fileSig(name, exp)}`;
}
function fileAccess(req, res, next) {
  const { exp, sig } = req.query;
  if (sig && exp && Number(exp) > Date.now() / 1000) {
    const expected = fileSig(decodeURIComponent(req.path.slice(1)), exp);
    if (String(sig).length === expected.length && crypto.timingSafeEqual(Buffer.from(String(sig)), Buffer.from(expected))) return next();
  }
  return requireUser(req, res, next);
}
app.use('/files', fileAccess, serve);

// ---------- Uploads ----------
const upload = multer({
  storage: multer.diskStorage({
    destination: UPLOAD_DIR,
    filename: (req, file, cb) => cb(null, `${Date.now()}-${crypto.randomBytes(6).toString('hex')}${path.extname(file.originalname).toLowerCase().replace(/[^a-z0-9.]/g, '').slice(0, 10)}`),
  }),
  limits: { fileSize: 50 * 1024 * 1024, files: 40 },
});
// multer liefert Dateinamen als latin1 – für Umlaute nach UTF-8 umwandeln
const fixName = (n) => Buffer.from(n, 'latin1').toString('utf8');

async function saveFiles(propertyId, files, user, forcedKind) {
  if (!files.length) return;
  const names = [];
  for (const f of files) {
    const kind = forcedKind || (f.mimetype.startsWith('image/') ? 'image' : f.mimetype === 'application/pdf' ? 'expose' : 'doc');
    await all('INSERT INTO files (property_id, kind, stored_name, original_name, mime, size, uploaded_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      propertyId, kind, f.filename, fixName(f.originalname), f.mimetype, f.size, user, now());
    names.push(fixName(f.originalname));
  }
  // erstes Bild automatisch als Titelbild
  const hasCover = await get("SELECT 1 FROM files WHERE property_id = ? AND kind = 'image' AND is_cover = 1", propertyId);
  if (!hasCover) await all("UPDATE files SET is_cover = 1 WHERE id = (SELECT id FROM files WHERE property_id = ? AND kind = 'image' ORDER BY id LIMIT 1)", propertyId);
  await logActivity(propertyId, user, 'upload', `${names.length} Datei(en) hochgeladen: ${names.join(', ')}`);
}

// ---------- Hilfen ----------
const FIELDS = ['title', 'address', 'city', 'type', 'price', 'living_area', 'plot_area', 'rooms', 'units', 'year_built', 'rent_yearly', 'hausgeld', 'energy_class', 'source', 'link', 'contact', 'notes'];
const NUMERIC = new Set(['price', 'living_area', 'plot_area', 'rooms', 'units', 'year_built', 'rent_yearly', 'hausgeld']);
// Deutsche Schreibweise (450.000 / 3,5) ebenso wie 3.5 verstehen
function parseNumber(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  let t = String(v).replace(/[\s€]/g, '');
  if (t.includes(',') || /^-?\d{1,3}(\.\d{3})+$/.test(t)) t = t.replace(/\./g, '').replace(',', '.');
  return t !== '' && Number.isFinite(Number(t)) ? Number(t) : null;
}
function cleanFields(body) {
  const out = {};
  for (const k of FIELDS) {
    if (!(k in body)) continue;
    let v = body[k];
    if (NUMERIC.has(k)) {
      v = v == null ? null : parseNumber(v);
    } else v = v == null ? null : String(v).slice(0, 5000);
    out[k] = v;
  }
  return out;
}

function ratingSummary(rows) {
  const ratings = rows.map((r) => {
    const scores = JSON.parse(r.scores || '{}');
    const vals = Object.values(scores).filter((v) => v >= 1 && v <= 5);
    return { user: r.user, scores, verdict: r.verdict, comment: r.comment, updated_at: r.updated_at, avg: vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : null };
  });
  const avgs = ratings.map((r) => r.avg).filter((v) => v != null);
  return { ratings, avg: avgs.length ? avgs.reduce((a, b) => a + b, 0) / avgs.length : null };
}

// files: Titelbild zuerst sortiert
function listItem(p, files, ratingRows) {
  const images = files.filter((f) => f.kind === 'image');
  const cover = images[0];
  const { ratings, avg } = ratingSummary(ratingRows);
  const ai = p.ai_analysis ? JSON.parse(p.ai_analysis) : null;
  return {
    id: p.id, title: p.title, city: p.city, address: p.address, type: p.type, price: p.price, living_area: p.living_area,
    rooms: p.rooms, rent_yearly: p.rent_yearly, status: p.status, created_by: p.created_by, created_at: p.created_at, updated_at: p.updated_at,
    cover: cover ? `/files/${cover.stored_name}` : null, images: images.length, exposes: files.filter((f) => f.kind === 'expose').length,
    rating_avg: avg, verdicts: ratings.map((r) => ({ user: r.user, verdict: r.verdict, avg: r.avg })),
    ai_status: p.ai_status, ai_score: ai?.assessment?.score ?? null,
  };
}

async function fullProperty(id) {
  const [p, fileRows, activity, ratingRows] = await Promise.all([
    get('SELECT * FROM properties WHERE id = ?', id),
    all('SELECT * FROM files WHERE property_id = ? ORDER BY is_cover DESC, id', id),
    all('SELECT * FROM activity WHERE property_id = ? ORDER BY id DESC LIMIT 200', id),
    all('SELECT * FROM ratings WHERE property_id = ? ORDER BY "user"', id),
  ]);
  if (!p) return null;
  const files = fileRows
    .map((f) => ({ ...f, url: `/files/${f.stored_name}`, signed_url: signedFileUrl(f.stored_name) }));
  return { ...p, ai_analysis: p.ai_analysis ? JSON.parse(p.ai_analysis) : null, files, activity, ...ratingSummary(ratingRows) };
}

const toId = (v) => (/^\d{1,9}$/.test(v) ? Number(v) : 0);
const getId = async (req, res) => {
  const id = toId(req.params.id);
  if (!(await get('SELECT 1 FROM properties WHERE id = ?', id))) {
    res.status(404).json({ error: 'Immobilie nicht gefunden' });
    return null;
  }
  return id;
};

function startAnalysis(id, user) {
  analyzeProperty(id, user).catch(async (err) => {
    console.error(`KI-Analyse #${id} fehlgeschlagen:`, err.message);
    await all("UPDATE properties SET ai_status = 'error', ai_error = ? WHERE id = ? AND ai_status = 'running'", err.userMessage || err.message, id);
  }).catch((err) => console.error(err.message));
}

const touch = (id) => all('UPDATE properties SET updated_at = ? WHERE id = ?', now(), id);

// ---------- API ----------
app.get('/api/properties', h(async (req, res) => {
  const [props, files, ratings] = await Promise.all([
    all('SELECT * FROM properties ORDER BY updated_at DESC, id DESC'),
    all('SELECT property_id, kind, stored_name FROM files ORDER BY is_cover DESC, id'),
    all('SELECT * FROM ratings ORDER BY "user"'),
  ]);
  const byProperty = (rows) => {
    const map = new Map();
    for (const r of rows) map.set(r.property_id, [...(map.get(r.property_id) || []), r]);
    return (id) => map.get(id) || [];
  };
  const filesOf = byProperty(files);
  const ratingsOf = byProperty(ratings);
  res.json(props.map((p) => listItem(p, filesOf(p.id), ratingsOf(p.id))));
}));

app.post('/api/properties', upload.array('files'), h(async (req, res) => {
  const fields = cleanFields(req.body || {});
  const files = req.files || [];
  if (!fields.title) {
    const firstPdf = files.find((f) => f.mimetype === 'application/pdf');
    fields.title = firstPdf ? `Neues Exposé – ${fixName(firstPdf.originalname).replace(/\.pdf$/i, '')}` : 'Neues Exposé';
  }
  await store(files);
  const cols = Object.keys(fields);
  const { id } = await get(
    `INSERT INTO properties (${cols.join(', ')}, status, created_by, created_at, updated_at) VALUES (${cols.map(() => '?').join(', ')}, 'eingang', ?, ?, ?) RETURNING id`,
    ...cols.map((c) => fields[c]), req.user, now(), now(),
  );
  await logActivity(id, req.user, 'created', 'Immobilie angelegt (Eingang)');
  await saveFiles(id, files, req.user);
  const autoAnalyze = req.body?.analyze !== 'false' && aiEnabled() && files.some((f) => f.mimetype === 'application/pdf');
  if (autoAnalyze) {
    await all("UPDATE properties SET ai_status = 'running' WHERE id = ?", id);
    startAnalysis(id, req.user);
  }
  res.status(201).json(await fullProperty(id));
}));

app.get('/api/properties/:id', h(async (req, res) => {
  const id = await getId(req, res);
  if (id != null) res.json(await fullProperty(id));
}));

app.patch('/api/properties/:id', h(async (req, res) => {
  const id = await getId(req, res);
  if (id == null) return;
  const fields = cleanFields(req.body || {});
  if ('title' in fields && !fields.title) return res.status(400).json({ error: 'Titel darf nicht leer sein' });
  const cols = Object.keys(fields);
  if (cols.length) {
    await all(`UPDATE properties SET ${cols.map((c) => `${c} = ?`).join(', ')}, updated_at = ? WHERE id = ?`, ...cols.map((c) => fields[c]), now(), id);
  }
  res.json(await fullProperty(id));
}));

app.put('/api/properties/:id/status', h(async (req, res) => {
  const id = await getId(req, res);
  if (id == null) return;
  const status = req.body?.status;
  if (!STATUS_KEYS.includes(status)) return res.status(400).json({ error: 'Unbekannter Status' });
  const old = (await get('SELECT status FROM properties WHERE id = ?', id)).status;
  if (old !== status) {
    await all('UPDATE properties SET status = ?, updated_at = ? WHERE id = ?', status, now(), id);
    const note = req.body?.note ? ` – ${String(req.body.note).slice(0, 500)}` : '';
    await logActivity(id, req.user, 'status', `Status: ${statusLabel(old)} → ${statusLabel(status)}${note}`);
  }
  res.json(await fullProperty(id));
}));

app.delete('/api/properties/:id', h(async (req, res) => {
  const id = await getId(req, res);
  if (id == null) return;
  const files = await all('SELECT stored_name FROM files WHERE property_id = ?', id);
  await all('DELETE FROM properties WHERE id = ?', id);
  await remove(files.map((f) => f.stored_name));
  res.json({ ok: true });
}));

app.post('/api/properties/:id/files', upload.array('files'), h(async (req, res) => {
  const id = await getId(req, res);
  if (id == null) return;
  const kind = ['expose', 'image', 'doc'].includes(req.body?.kind) ? req.body.kind : undefined;
  await store(req.files || []);
  await saveFiles(id, req.files || [], req.user, kind);
  await touch(id);
  res.json(await fullProperty(id));
}));

app.patch('/api/files/:fileId', h(async (req, res) => {
  const f = await get('SELECT * FROM files WHERE id = ?', toId(req.params.fileId));
  if (!f) return res.status(404).json({ error: 'Datei nicht gefunden' });
  if (req.body?.is_cover) {
    await all('UPDATE files SET is_cover = CASE WHEN id = ? THEN 1 ELSE 0 END WHERE property_id = ?', f.id, f.property_id);
  }
  if (['expose', 'image', 'doc'].includes(req.body?.kind)) await all('UPDATE files SET kind = ? WHERE id = ?', req.body.kind, f.id);
  res.json(await fullProperty(f.property_id));
}));

app.delete('/api/files/:fileId', h(async (req, res) => {
  const f = await get('SELECT * FROM files WHERE id = ?', toId(req.params.fileId));
  if (!f) return res.status(404).json({ error: 'Datei nicht gefunden' });
  await all('DELETE FROM files WHERE id = ?', f.id);
  await remove([f.stored_name]);
  res.json(await fullProperty(f.property_id));
}));

app.put('/api/properties/:id/rating', h(async (req, res) => {
  const id = await getId(req, res);
  if (id == null) return;
  const scores = {};
  for (const c of CRITERIA) {
    const v = Number(req.body?.scores?.[c.key]);
    if (v >= 1 && v <= 5) scores[c.key] = Math.round(v);
  }
  const verdict = ['ja', 'vielleicht', 'nein'].includes(req.body?.verdict) ? req.body.verdict : null;
  const comment = req.body?.comment ? String(req.body.comment).slice(0, 5000) : null;
  await all(`INSERT INTO ratings (property_id, "user", scores, verdict, comment, updated_at) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(property_id, "user") DO UPDATE SET scores = excluded.scores, verdict = excluded.verdict, comment = excluded.comment, updated_at = excluded.updated_at`,
  id, req.user, JSON.stringify(scores), verdict, comment, now());
  await touch(id);
  res.json(await fullProperty(id));
}));

app.post('/api/properties/:id/comments', h(async (req, res) => {
  const id = await getId(req, res);
  if (id == null) return;
  const text = String(req.body?.text || '').trim().slice(0, 5000);
  if (!text) return res.status(400).json({ error: 'Kommentar ist leer' });
  await logActivity(id, req.user, 'comment', text);
  res.json(await fullProperty(id));
}));

app.post('/api/properties/:id/analyze', h(async (req, res) => {
  const id = await getId(req, res);
  if (id == null) return;
  if (!aiEnabled()) return res.status(400).json({ error: 'KI-Analyse ist nicht konfiguriert (ANTHROPIC_API_KEY fehlt)' });
  if (!(await get("SELECT 1 FROM files WHERE property_id = ? AND kind = 'expose' AND mime = 'application/pdf'", id))) {
    return res.status(400).json({ error: 'Bitte zuerst ein Exposé als PDF hochladen' });
  }
  await all("UPDATE properties SET ai_status = 'running', ai_error = NULL WHERE id = ?", id);
  startAnalysis(id, req.user);
  res.status(202).json(await fullProperty(id));
}));

app.use((err, req, res, next) => {
  if (err instanceof multer.MulterError) return res.status(400).json({ error: `Upload-Fehler: ${err.message}` });
  console.error(err);
  res.status(500).json({ error: err.userMessage || 'Interner Fehler' });
});

// ---------- Frontend ----------
app.use(express.static(path.resolve('public')));
app.get(/^\/(?!api|files).*/, (req, res) => res.sendFile(path.resolve('public/index.html')));

ready().catch((err) => console.error('Datenbank nicht erreichbar:', err.message));

app.listen(PORT, () => {
  console.log(`Immo-App läuft auf http://localhost:${PORT}`);
  console.log(`Nutzer: ${USERS.join(', ')} · Passwort: ${PASSWORD ? 'aktiv' : 'AUS (APP_PASSWORD setzen!)'} · KI: ${aiEnabled() ? 'aktiv' : 'aus'}`);
});
