const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const express = require('express');
const { db, PHOTO_DIR } = require('./db');

const PORT = process.env.PORT || 3000;
const SESSION_DAYS = 30;
const COOKIE = 'valet_session';
const GARAGES = ['VIP', 'REGULAR'];
const ROLE_RANK = { staff: 0, supervisor: 1, manager: 2 };

const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use(express.json({ limit: '15mb' }));
app.use((req, res, next) => {
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('Referrer-Policy', 'same-origin');
  res.set('X-Frame-Options', 'DENY');
  next();
});

// ---------- helpers ----------
const now = () => new Date().toISOString();
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
const str = (v, max = 200) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return `scrypt$${salt}$${hash}`;
}
function verifyPassword(password, stored) {
  const [, salt, hash] = String(stored).split('$');
  if (!salt || !hash) return false;
  const test = crypto.scryptSync(password, salt, 64);
  const known = Buffer.from(hash, 'hex');
  return known.length === test.length && crypto.timingSafeEqual(known, test);
}

function parseCookies(header = '') {
  const out = {};
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function startSession(req, res, userId) {
  const token = crypto.randomBytes(32).toString('hex');
  const expires = new Date(Date.now() + SESSION_DAYS * 864e5);
  db.prepare('INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)')
    .run(sha256(token), userId, now(), expires.toISOString());
  const secure = req.secure ? '; Secure' : '';
  res.set('Set-Cookie', `${COOKIE}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SESSION_DAYS * 86400}${secure}`);
}

function currentUser(req) {
  const token = parseCookies(req.headers.cookie)[COOKIE];
  if (!token) return null;
  const row = db.prepare(`
    SELECT u.id, u.name, u.email, u.role, u.status, s.expires_at
    FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ?`).get(sha256(token));
  if (!row || row.expires_at < now()) return null;
  return row;
}

const publicUser = (u) => ({ id: u.id, name: u.name, email: u.email, role: u.role, status: u.status });

// Every data route requires a signed-in, approved team member.
function auth(req, res, next) {
  const user = currentUser(req);
  if (!user) return res.status(401).json({ error: 'Please sign in.' });
  if (user.status !== 'approved') return res.status(403).json({ error: 'Your account is not approved yet.' });
  req.user = user;
  next();
}
const requireRole = (min) => (req, res, next) =>
  ROLE_RANK[req.user.role] >= ROLE_RANK[min] ? next() : res.status(403).json({ error: 'Not allowed for your role.' });

// Reject cross-site form posts: every write must be JSON.
app.use('/api', (req, res, next) => {
  if (req.method !== 'GET' && !req.is('application/json')) return res.status(415).json({ error: 'JSON required.' });
  next();
});

// Very small in-memory rate limiter for login/register.
const attempts = new Map();
function rateLimit(req, res, next) {
  const key = req.ip;
  const t = Date.now();
  const list = (attempts.get(key) || []).filter((x) => t - x < 15 * 60e3);
  if (list.length >= 20) return res.status(429).json({ error: 'Too many attempts. Try again in a few minutes.' });
  list.push(t);
  attempts.set(key, list);
  next();
}

function savePhoto(dataUrl) {
  const m = /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl || '');
  if (!m) return null;
  const buf = Buffer.from(m[2], 'base64');
  if (buf.length === 0 || buf.length > 10 * 1024 * 1024) return null;
  const name = `${crypto.randomBytes(16).toString('hex')}.${m[1] === 'jpeg' ? 'jpg' : m[1]}`;
  fs.writeFileSync(path.join(PHOTO_DIR, name), buf);
  return name;
}

function parkingFields(body) {
  const f = {
    guest_name: str(body.guest_name, 120),
    room_number: str(body.room_number, 20),
    registration: str(body.registration, 20).toUpperCase(),
    car_brand: str(body.car_brand, 80),
    departure_date: /^\d{4}-\d{2}-\d{2}$/.test(body.departure_date || '') ? body.departure_date : '',
    parked_by: str(body.parked_by, 80),
    charged: str(body.charged, 120),
    notes: str(body.notes, 1000),
  };
  if (!f.guest_name) return { error: 'Guest name is required.' };
  if (!f.registration) return { error: 'Registration / licence plate is required.' };
  return { f };
}

// ---------- realtime sync (Server-Sent Events) ----------
// Every open app keeps a connection here; any change is pushed to all of them instantly.
const listeners = new Set();
function broadcast(type, data = {}) {
  const msg = `event: change\ndata: ${JSON.stringify({ type, ...data, at: now() })}\n\n`;
  for (const res of listeners) res.write(msg);
}
app.get('/api/events', auth, (req, res) => {
  res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  res.flushHeaders();
  res.write('retry: 3000\n\n');
  listeners.add(res);
  const ping = setInterval(() => res.write(': ping\n\n'), 25e3);
  req.on('close', () => { clearInterval(ping); listeners.delete(res); });
});

// ---------- auth routes ----------
app.post('/api/auth/register', rateLimit, (req, res) => {
  const name = str(req.body.name, 80);
  const email = str(req.body.email, 120).toLowerCase();
  const password = typeof req.body.password === 'string' ? req.body.password : '';
  if (!name || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return res.status(400).json({ error: 'Enter your name and a valid email.' });
  if (password.length < 8) return res.status(400).json({ error: 'Password must be at least 8 characters.' });
  if (db.prepare('SELECT 1 FROM users WHERE email = ?').get(email)) return res.status(409).json({ error: 'An account with this email already exists.' });

  // The very first account becomes the manager so someone can approve everyone else.
  const first = db.prepare('SELECT COUNT(*) AS n FROM users').get().n === 0;
  const info = db.prepare('INSERT INTO users (name, email, password_hash, role, status, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(name, email, hashPassword(password), first ? 'manager' : 'staff', first ? 'approved' : 'pending', now());
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(info.lastInsertRowid);
  if (first) startSession(req, res, user.id);
  else broadcast('users');
  res.json({ user: publicUser(user) });
});

app.post('/api/auth/login', rateLimit, (req, res) => {
  const email = str(req.body.email, 120).toLowerCase();
  const password = typeof req.body.password === 'string' ? req.body.password : '';
  const user = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
  if (!user || !verifyPassword(password, user.password_hash)) return res.status(401).json({ error: 'Wrong email or password.' });
  if (user.status === 'pending') return res.status(403).json({ error: 'Your account is waiting for approval by a supervisor or manager.' });
  if (user.status !== 'approved') return res.status(403).json({ error: 'Your account is not active. Please speak to a manager.' });
  startSession(req, res, user.id);
  res.json({ user: publicUser(user) });
});

app.post('/api/auth/logout', (req, res) => {
  const token = parseCookies(req.headers.cookie)[COOKIE];
  if (token) db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(sha256(token));
  res.set('Set-Cookie', `${COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`);
  res.json({ ok: true });
});

app.get('/api/me', auth, (req, res) => {
  const pending = ROLE_RANK[req.user.role] >= 1
    ? db.prepare("SELECT COUNT(*) AS n FROM users WHERE status = 'pending'").get().n : 0;
  res.json({ user: publicUser(req.user), pendingApprovals: pending });
});

// ---------- spots ----------
app.get('/api/spots', auth, (req, res) => {
  const garage = GARAGES.includes(req.query.garage) ? req.query.garage : null;
  const spots = db.prepare(`SELECT id, garage, label, info, sort_order FROM spots
    WHERE active = 1 ${garage ? 'AND garage = ?' : ''} ORDER BY garage, sort_order, id`).all(...(garage ? [garage] : []));
  const parked = new Map(db.prepare('SELECT * FROM parkings WHERE checked_out_at IS NULL').all().map((p) => [p.spot_id, p]));
  res.json({ spots: spots.map((s) => ({ ...s, parking: parked.get(s.id) || null })) });
});

app.post('/api/spots', auth, requireRole('manager'), (req, res) => {
  const garage = req.body.garage;
  const label = str(req.body.label, 20);
  if (!GARAGES.includes(garage) || !label) return res.status(400).json({ error: 'Garage and spot number are required.' });
  const max = db.prepare('SELECT COALESCE(MAX(sort_order), 0) AS m FROM spots WHERE garage = ?').get(garage).m;
  try {
    db.prepare('INSERT INTO spots (garage, label, info, sort_order) VALUES (?, ?, ?, ?)').run(garage, label, str(req.body.info, 300), max + 10);
  } catch {
    return res.status(409).json({ error: `Spot ${label} already exists in this garage.` });
  }
  broadcast('spots', { garage });
  res.json({ ok: true });
});

app.patch('/api/spots/:id', auth, requireRole('manager'), (req, res) => {
  const spot = db.prepare('SELECT * FROM spots WHERE id = ? AND active = 1').get(req.params.id);
  if (!spot) return res.status(404).json({ error: 'Spot not found.' });
  const label = str(req.body.label, 20) || spot.label;
  const info = typeof req.body.info === 'string' ? str(req.body.info, 300) : spot.info;
  const sort = Number.isInteger(req.body.sort_order) ? req.body.sort_order : spot.sort_order;
  try {
    db.prepare('UPDATE spots SET label = ?, info = ?, sort_order = ? WHERE id = ?').run(label, info, sort, spot.id);
  } catch {
    return res.status(409).json({ error: `Spot ${label} already exists in this garage.` });
  }
  broadcast('spots', { garage: spot.garage });
  res.json({ ok: true });
});

app.delete('/api/spots/:id', auth, requireRole('manager'), (req, res) => {
  const busy = db.prepare('SELECT 1 FROM parkings WHERE spot_id = ? AND checked_out_at IS NULL').get(req.params.id);
  if (busy) return res.status(409).json({ error: 'Check the car out of this spot before removing it.' });
  db.prepare('UPDATE spots SET active = 0 WHERE id = ?').run(req.params.id);
  broadcast('spots');
  res.json({ ok: true });
});

// ---------- parkings ----------
app.post('/api/parkings', auth, (req, res) => {
  const spot = db.prepare('SELECT * FROM spots WHERE id = ? AND active = 1').get(req.body.spot_id);
  if (!spot) return res.status(404).json({ error: 'Spot not found.' });
  const { f, error } = parkingFields(req.body);
  if (error) return res.status(400).json({ error });
  const photo = savePhoto(req.body.photo);
  if (!photo) return res.status(400).json({ error: 'Please take a photo of the car.' });
  try {
    const info = db.prepare(`
      INSERT INTO parkings (spot_id, garage, spot_label, guest_name, room_number, registration, car_brand,
        departure_date, parked_by, charged, notes, photo, parked_at, created_by_name)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(spot.id, spot.garage, spot.label, f.guest_name, f.room_number, f.registration, f.car_brand,
        f.departure_date, f.parked_by || req.user.name, f.charged, f.notes, photo, now(), req.user.name);
    broadcast('parked', { garage: spot.garage, label: spot.label, by: req.user.name });
    res.json({ id: info.lastInsertRowid });
  } catch {
    fs.rmSync(path.join(PHOTO_DIR, photo), { force: true });
    res.status(409).json({ error: 'Someone just parked a car in this spot. Refresh and pick another.' });
  }
});

app.get('/api/parkings/:id', auth, (req, res) => {
  const p = db.prepare('SELECT * FROM parkings WHERE id = ?').get(req.params.id);
  if (!p) return res.status(404).json({ error: 'Not found.' });
  res.json({ parking: p });
});

app.patch('/api/parkings/:id', auth, (req, res) => {
  const p = db.prepare('SELECT * FROM parkings WHERE id = ? AND checked_out_at IS NULL').get(req.params.id);
  if (!p) return res.status(404).json({ error: 'This car is no longer parked.' });
  const { f, error } = parkingFields(req.body);
  if (error) return res.status(400).json({ error });

  let spot = { id: p.spot_id, garage: p.garage, label: p.spot_label };
  if (req.body.spot_id && Number(req.body.spot_id) !== p.spot_id) {
    spot = db.prepare('SELECT * FROM spots WHERE id = ? AND active = 1').get(req.body.spot_id);
    if (!spot) return res.status(404).json({ error: 'Spot not found.' });
  }
  let photo = p.photo;
  if (req.body.photo) {
    photo = savePhoto(req.body.photo);
    if (!photo) return res.status(400).json({ error: 'That photo could not be read.' });
  }
  try {
    db.prepare(`
      UPDATE parkings SET spot_id = ?, garage = ?, spot_label = ?, guest_name = ?, room_number = ?, registration = ?,
        car_brand = ?, departure_date = ?, parked_by = ?, charged = ?, notes = ?, photo = ?, updated_at = ?, updated_by_name = ?
      WHERE id = ?`)
      .run(spot.id, spot.garage, spot.label, f.guest_name, f.room_number, f.registration, f.car_brand,
        f.departure_date, f.parked_by, f.charged, f.notes, photo, now(), req.user.name, p.id);
  } catch {
    return res.status(409).json({ error: 'That spot is already taken.' });
  }
  if (photo !== p.photo && p.photo) fs.rmSync(path.join(PHOTO_DIR, p.photo), { force: true });
  broadcast('updated', { garage: spot.garage, label: spot.label, by: req.user.name });
  res.json({ ok: true });
});

app.post('/api/parkings/:id/checkout', auth, (req, res) => {
  const r = db.prepare('UPDATE parkings SET checked_out_at = ?, checked_out_by_name = ? WHERE id = ? AND checked_out_at IS NULL')
    .run(now(), req.user.name, req.params.id);
  if (r.changes === 0) return res.status(409).json({ error: 'This car was already checked out.' });
  const p = db.prepare('SELECT garage, spot_label FROM parkings WHERE id = ?').get(req.params.id);
  broadcast('checkout', { garage: p.garage, label: p.spot_label, by: req.user.name });
  res.json({ ok: true });
});

// ---------- history ----------
function historyQuery(q) {
  const where = [];
  const args = [];
  if (q.status === 'parked') where.push('checked_out_at IS NULL');
  else if (q.status !== 'all') where.push('checked_out_at IS NOT NULL');
  if (GARAGES.includes(q.garage)) { where.push('garage = ?'); args.push(q.garage); }
  // A stay matches the date range if it overlaps it.
  if (q.from) { where.push('(checked_out_at IS NULL OR checked_out_at >= ?)'); args.push(String(q.from)); }
  if (q.to) { where.push('parked_at <= ?'); args.push(String(q.to)); }
  const term = str(q.q, 100);
  if (term) {
    const like = `%${term.replace(/[%_\\]/g, (c) => '\\' + c)}%`;
    const plate = `%${term.toUpperCase().replace(/[\s-]/g, '').replace(/[%_\\]/g, (c) => '\\' + c)}%`;
    where.push(`(guest_name LIKE ? ESCAPE '\\' OR room_number LIKE ? ESCAPE '\\' OR car_brand LIKE ? ESCAPE '\\'
      OR parked_by LIKE ? ESCAPE '\\' OR spot_label LIKE ? ESCAPE '\\' OR notes LIKE ? ESCAPE '\\'
      OR REPLACE(REPLACE(registration, ' ', ''), '-', '') LIKE ? ESCAPE '\\')`);
    args.push(like, like, like, like, like, like, plate);
  }
  return { sql: where.length ? `WHERE ${where.join(' AND ')}` : '', args };
}

app.get('/api/history', auth, (req, res) => {
  const { sql, args } = historyQuery(req.query);
  const pageSize = 50;
  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  const total = db.prepare(`SELECT COUNT(*) AS n FROM parkings ${sql}`).get(...args).n;
  const rows = db.prepare(`SELECT * FROM parkings ${sql} ORDER BY COALESCE(checked_out_at, parked_at) DESC LIMIT ? OFFSET ?`)
    .all(...args, pageSize, (page - 1) * pageSize);
  res.json({ rows, total, page, pageSize });
});

app.get('/api/history.csv', auth, (req, res) => {
  const { sql, args } = historyQuery(req.query);
  const rows = db.prepare(`SELECT * FROM parkings ${sql} ORDER BY COALESCE(checked_out_at, parked_at) DESC`).all(...args);
  const cols = ['garage', 'spot_label', 'guest_name', 'room_number', 'registration', 'car_brand', 'departure_date',
    'parked_by', 'charged', 'notes', 'parked_at', 'created_by_name', 'checked_out_at', 'checked_out_by_name'];
  const cell = (v) => {
    let s = v == null ? '' : String(v);
    if (/^[=+\-@]/.test(s)) s = "'" + s; // stop spreadsheet formula injection
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const csv = [cols.join(','), ...rows.map((r) => cols.map((c) => cell(r[c])).join(','))].join('\n');
  res.set('Content-Type', 'text/csv; charset=utf-8');
  res.set('Content-Disposition', 'attachment; filename="parking-history.csv"');
  res.send('﻿' + csv);
});

// ---------- team / approvals ----------
app.get('/api/users', auth, requireRole('supervisor'), (req, res) => {
  const users = db.prepare(`SELECT id, name, email, role, status, created_at, reviewed_by, reviewed_at FROM users
    ORDER BY CASE status WHEN 'pending' THEN 0 WHEN 'approved' THEN 1 ELSE 2 END, name`).all();
  res.json({ users });
});

app.patch('/api/users/:id', auth, requireRole('supervisor'), (req, res) => {
  const target = db.prepare('SELECT * FROM users WHERE id = ?').get(req.params.id);
  if (!target) return res.status(404).json({ error: 'User not found.' });
  if (target.id === req.user.id) return res.status(400).json({ error: "You can't change your own account here." });
  const isManager = req.user.role === 'manager';
  if (!isManager && target.role !== 'staff') return res.status(403).json({ error: 'Only managers can change supervisors or managers.' });

  const status = ['approved', 'rejected', 'disabled', 'pending'].includes(req.body.status) ? req.body.status : target.status;
  let role = target.role;
  if (req.body.role && req.body.role !== target.role) {
    if (!isManager) return res.status(403).json({ error: 'Only managers can change roles.' });
    if (!(req.body.role in ROLE_RANK)) return res.status(400).json({ error: 'Unknown role.' });
    role = req.body.role;
  }
  db.prepare('UPDATE users SET status = ?, role = ?, reviewed_by = ?, reviewed_at = ? WHERE id = ?')
    .run(status, role, req.user.name, now(), target.id);
  if (status !== 'approved') db.prepare('DELETE FROM sessions WHERE user_id = ?').run(target.id);
  broadcast('users');
  res.json({ ok: true });
});

// ---------- photos (only for signed-in team members) ----------
app.get('/photos/:name', auth, (req, res) => {
  if (!/^[a-f0-9]{32}\.(jpg|png|webp)$/.test(req.params.name)) return res.sendStatus(404);
  res.set('Cache-Control', 'private, max-age=31536000, immutable');
  res.sendFile(path.join(PHOTO_DIR, req.params.name), (err) => err && !res.headersSent && res.sendStatus(404));
});

app.use(express.static(path.join(__dirname, 'public'), { index: 'index.html' }));
app.use('/api', (req, res) => res.status(404).json({ error: 'Not found.' }));

// Clean up expired sessions once a day.
setInterval(() => db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(now()), 864e5).unref();

app.listen(PORT, () => console.log(`Valet parking app running on http://localhost:${PORT}`));
