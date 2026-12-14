const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const express = require('express');
const cookieParser = require('cookie-parser');
const bcrypt = require('bcryptjs');
const multer = require('multer');
const { db, DATA_DIR } = require('./db');

const SESSION_DAYS = 7;
const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
const BACKUP_DIR = path.join(DATA_DIR, 'backups');
fs.mkdirSync(BACKUP_DIR, { recursive: true });
const IMAGE_TYPES = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/gif': '.gif', 'image/webp': '.webp' };
const SEVERITIES = ['low', 'medium', 'high', 'critical'];
const PRIORITIES = ['P1', 'P2', 'P3', 'P4'];
const STATUS_LABELS = {
  todo: 'To Do', blocked: 'Blocked', up_next: 'Up Next', in_progress: 'In Progress',
  in_review: 'In Review', reopened: 'Re Opened', ready_for_qa: 'Ready for QA', done: 'Done',
};
const STATUSES = Object.keys(STATUS_LABELS);

// First admin comes from env vars; never hardcode credentials.
function seedAdmin() {
  if (db.prepare('SELECT COUNT(*) c FROM users').get().c > 0) return;
  const email = process.env.ADMIN_EMAIL;
  const password = process.env.ADMIN_PASSWORD;
  if (!email || !password) {
    console.error('No users exist. Set ADMIN_EMAIL and ADMIN_PASSWORD to create the first admin.');
    process.exit(1);
  }
  db.prepare('INSERT INTO users (name, email, password_hash, role) VALUES (?,?,?,?)')
    .run(process.env.ADMIN_NAME || 'Admin', email.toLowerCase(), bcrypt.hashSync(password, 10), 'admin');
  console.log(`Created admin user ${email}`);
}
seedAdmin();

const app = express();
// Set TRUST_PROXY=1 when running behind a single reverse proxy (Render, Railway, nginx) so req.ip is the real client.
if (process.env.TRUST_PROXY) app.set('trust proxy', Number(process.env.TRUST_PROXY) || 1);
app.use(express.json({ limit: '100kb' }));
app.use(cookieParser());
app.use(express.static(path.join(__dirname, 'public')));

app.get('/healthz', (req, res) => res.json({ ok: true }));

// Public, non-secret branding for the login page and header.
app.get('/api/config', (req, res) => {
  const color = process.env.BRAND_COLOR;
  const logo = process.env.BRAND_LOGO;
  res.json({
    name: process.env.BRAND_NAME || 'BugTracker',
    color: color && /^#[0-9a-fA-F]{6}$/.test(color) ? color : null,
    logo: logo && /^(https:\/\/|\/)/.test(logo) ? logo : null,
  });
});

// ---------- auth ----------
const cookieOpts = {
  httpOnly: true,
  sameSite: 'lax',
  secure: process.env.COOKIE_SECURE === 'true',
  maxAge: SESSION_DAYS * 86400 * 1000,
};

function auth(req, res, next) {
  const token = req.cookies.sid;
  if (token) {
    const row = db.prepare(
      `SELECT u.id, u.name, u.email, u.role FROM sessions s JOIN users u ON u.id = s.user_id
       WHERE s.token = ? AND s.expires_at > ? AND u.active = 1`
    ).get(token, Date.now());
    if (row) { req.user = row; return next(); }
  }
  res.status(401).json({ error: 'Not signed in' });
}
const adminOnly = (req, res, next) =>
  req.user.role === 'admin' ? next() : res.status(403).json({ error: 'Admin only' });

// In-memory throttle on FAILED attempts only: 10 failures / 15 min per IP + route group.
// Successful requests never count, so a team behind one office IP is not locked out.
const failures = new Map();
const WINDOW_MS = 15 * 60 * 1000;
const MAX_FAILS = 10;
const recent = (key) => {
  const now = Date.now();
  const list = (failures.get(key) || []).filter((t) => now - t < WINDOW_MS);
  failures.set(key, list);
  return list;
};
const throttleKey = (req) => `${req.ip}:${req.path}`;
function throttle(req, res, next) {
  if (recent(throttleKey(req)).length >= MAX_FAILS) return res.status(429).json({ error: 'Too many failed attempts, try again later' });
  next();
}
const recordFailure = (req) => recent(throttleKey(req)).push(Date.now());

app.post('/api/login', throttle, (req, res) => {
  const { email, password } = req.body || {};
  if (typeof email !== 'string' || typeof password !== 'string') return res.status(400).json({ error: 'Email and password required' });
  const user = db.prepare('SELECT * FROM users WHERE email = ?').get(email.trim().toLowerCase());
  if (!user || !bcrypt.compareSync(password, user.password_hash)) { recordFailure(req); return res.status(401).json({ error: 'Invalid email or password' }); }
  if (!user.active) return res.status(403).json({ error: 'This account has been deactivated. Ask an admin.' });
  const token = crypto.randomBytes(32).toString('hex');
  db.prepare('INSERT INTO sessions (token, user_id, expires_at) VALUES (?,?,?)')
    .run(token, user.id, Date.now() + SESSION_DAYS * 86400 * 1000);
  res.cookie('sid', token, cookieOpts);
  res.json({ id: user.id, name: user.name, email: user.email, role: user.role });
});

app.post('/api/logout', auth, (req, res) => {
  db.prepare('DELETE FROM sessions WHERE token = ?').run(req.cookies.sid);
  res.clearCookie('sid');
  res.json({ ok: true });
});

app.get('/api/me', auth, (req, res) => res.json(req.user));

function validNewPassword(pw) {
  return typeof pw === 'string' && pw.length >= 8 && pw.length <= 200;
}

// Change own password. Requires the current password; other sessions are signed out.
app.post('/api/me/password', auth, throttle, (req, res) => {
  const { current_password, new_password } = req.body || {};
  if (typeof current_password !== 'string' || !validNewPassword(new_password)) {
    return res.status(400).json({ error: 'Current password and a new password of at least 8 characters are required' });
  }
  const row = db.prepare('SELECT password_hash FROM users WHERE id = ?').get(req.user.id);
  if (!bcrypt.compareSync(current_password, row.password_hash)) { recordFailure(req); return res.status(403).json({ error: 'Current password is incorrect' }); }
  if (current_password === new_password) return res.status(400).json({ error: 'New password must be different from the current one' });
  db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(bcrypt.hashSync(new_password, 10), req.user.id);
  db.prepare('DELETE FROM sessions WHERE user_id = ? AND token != ?').run(req.user.id, req.cookies.sid);
  res.json({ ok: true });
});

// ---------- users ----------
app.get('/api/users', auth, (req, res) => {
  res.json(db.prepare('SELECT id, name, email, role, active FROM users ORDER BY name').all());
});

app.post('/api/users', auth, adminOnly, (req, res) => {
  const { name, email, password, role } = req.body || {};
  if (![name, email, password].every((v) => typeof v === 'string' && v.trim())) return res.status(400).json({ error: 'name, email and password required' });
  if (password.length < 8) return res.status(400).json({ error: 'Password must be at least 8 characters' });
  const r = role === 'admin' ? 'admin' : 'member';
  try {
    const info = db.prepare('INSERT INTO users (name, email, password_hash, role) VALUES (?,?,?,?)')
      .run(name.trim(), email.trim().toLowerCase(), bcrypt.hashSync(password, 10), r);
    res.status(201).json({ id: info.lastInsertRowid, name: name.trim(), email: email.trim().toLowerCase(), role: r, active: 1 });
  } catch (e) {
    if (String(e.message).includes('UNIQUE')) return res.status(409).json({ error: 'Email already exists' });
    throw e;
  }
});

// Admin changes a user's role or active flag. Deactivating signs the user out everywhere but keeps their history.
// Admins cannot change themselves, so there is always at least one active admin.
app.patch('/api/users/:id', auth, adminOnly, (req, res) => {
  const id = Number(req.params.id);
  if (!db.prepare('SELECT 1 FROM users WHERE id = ?').get(id)) return res.status(404).json({ error: 'Not found' });
  if (id === req.user.id) return res.status(400).json({ error: 'You cannot change your own role or active status' });
  const { active, role } = req.body || {};
  if (active === undefined && role === undefined) return res.status(400).json({ error: 'Nothing to update' });
  if (active !== undefined && typeof active !== 'boolean') return res.status(400).json({ error: 'active must be true or false' });
  if (role !== undefined && !['admin', 'member'].includes(role)) return res.status(400).json({ error: 'role must be admin or member' });
  if (active !== undefined) {
    db.prepare('UPDATE users SET active = ? WHERE id = ?').run(active ? 1 : 0, id);
    if (!active) db.prepare('DELETE FROM sessions WHERE user_id = ?').run(id);
  }
  if (role !== undefined) db.prepare('UPDATE users SET role = ? WHERE id = ?').run(role, id);
  res.json(db.prepare('SELECT id, name, email, role, active FROM users WHERE id = ?').get(id));
});

// Admin sets a new password for a user (e.g. a forgotten or temporary one). Signs that user out everywhere.
app.post('/api/users/:id/password', auth, adminOnly, (req, res) => {
  const id = Number(req.params.id);
  const { new_password } = req.body || {};
  if (!validNewPassword(new_password)) return res.status(400).json({ error: 'New password must be at least 8 characters' });
  if (!db.prepare('SELECT 1 FROM users WHERE id = ?').get(id)) return res.status(404).json({ error: 'Not found' });
  db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(bcrypt.hashSync(new_password, 10), id);
  db.prepare('DELETE FROM sessions WHERE user_id = ? AND token != ?').run(id, req.cookies.sid);
  res.json({ ok: true });
});

// ---------- projects ----------
app.get('/api/projects', auth, (req, res) => {
  res.json(db.prepare('SELECT id, name, key FROM projects ORDER BY name').all());
});

app.post('/api/projects', auth, adminOnly, (req, res) => {
  const { name, key } = req.body || {};
  if (typeof name !== 'string' || !name.trim() || typeof key !== 'string' || !/^[A-Za-z0-9]{2,10}$/.test(key)) {
    return res.status(400).json({ error: 'name and key (2-10 letters/digits) required' });
  }
  try {
    const info = db.prepare('INSERT INTO projects (name, key) VALUES (?,?)').run(name.trim(), key.toUpperCase());
    res.status(201).json({ id: info.lastInsertRowid, name: name.trim(), key: key.toUpperCase() });
  } catch (e) {
    if (String(e.message).includes('UNIQUE')) return res.status(409).json({ error: 'Project key already exists' });
    throw e;
  }
});

// ---------- notifications (optional webhook, Slack/Discord compatible) ----------
// Set WEBHOOK_URL to a Slack or Discord incoming webhook. Set APP_URL to include links. Nothing is sent when unset.
function notify(text) {
  const url = process.env.WEBHOOK_URL;
  if (!url) return;
  fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text, content: text }),
    signal: AbortSignal.timeout(5000),
  }).catch((e) => console.error('Webhook notification failed:', e.message));
}
const bugUrl = (id) => (process.env.APP_URL ? ` ${process.env.APP_URL.replace(/\/$/, '')}/bugs/${id}` : '');

// ---------- bugs ----------
const BUG_SELECT = `
  SELECT b.*, p.key AS project_key, p.name AS project_name,
         r.name AS reporter_name, a.name AS assignee_name
  FROM bugs b
  JOIN projects p ON p.id = b.project_id
  JOIN users r ON r.id = b.reporter_id
  LEFT JOIN users a ON a.id = b.assignee_id`;

const shape = (b) => (b ? { ...b, labels: b.labels ? b.labels.split(',') : [] } : b);
const getBug = (id) => shape(db.prepare(`${BUG_SELECT} WHERE b.id = ?`).get(id));
const likeEscape = (s) => String(s).replace(/[\\%_]/g, (m) => '\\' + m);
const keyOf = (b) => `${b.project_key}-${b.id}`;

function buildFilter(query) {
  const where = [];
  const params = [];
  const { project, status, severity, assignee, label, q } = query;
  if (project) { where.push('b.project_id = ?'); params.push(Number(project)); }
  if (status && STATUSES.includes(status)) { where.push('b.status = ?'); params.push(status); }
  if (severity && SEVERITIES.includes(severity)) { where.push('b.severity = ?'); params.push(severity); }
  if (assignee === 'none') where.push('b.assignee_id IS NULL');
  else if (assignee) { where.push('b.assignee_id = ?'); params.push(Number(assignee)); }
  if (label) { where.push("(',' || b.labels || ',') LIKE ? ESCAPE '\\'"); params.push(`%,${likeEscape(String(label).toLowerCase())},%`); }
  if (q) {
    const like = `%${likeEscape(q)}%`;
    where.push("(b.title LIKE ? ESCAPE '\\' OR b.description LIKE ? ESCAPE '\\')");
    params.push(like, like);
  }
  return { sql: where.length ? 'WHERE ' + where.join(' AND ') : '', params };
}

app.get('/api/bugs', auth, (req, res) => {
  const f = buildFilter(req.query);
  res.json(db.prepare(`${BUG_SELECT} ${f.sql} ORDER BY b.updated_at DESC, b.id DESC`).all(...f.params).map(shape));
});

// CSV export honouring the same filters. Cells starting with = + - @ are prefixed so spreadsheets never run them as formulas.
function csvCell(v) {
  let s = v == null ? '' : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
app.get('/api/bugs.csv', auth, (req, res) => {
  const f = buildFilter(req.query);
  const rows = db.prepare(`${BUG_SELECT} ${f.sql} ORDER BY b.id`).all(...f.params).map(shape);
  const head = ['Key', 'Title', 'Project', 'Status', 'Severity', 'Priority', 'Assignee', 'Reporter', 'Labels', 'Created (UTC)', 'Updated (UTC)', 'Description'];
  const lines = [head.join(',')].concat(rows.map((b) => [keyOf(b), b.title, b.project_name, STATUS_LABELS[b.status], b.severity, b.priority,
    b.assignee_name, b.reporter_name, b.labels.join('; '), b.created_at, b.updated_at, b.description].map(csvCell).join(',')));
  res.set('Content-Type', 'text/csv; charset=utf-8');
  res.set('Content-Disposition', 'attachment; filename="bugs.csv"');
  res.send('﻿' + lines.join('\r\n') + '\r\n');
});

app.get('/api/labels', auth, (req, res) => {
  const set = new Set();
  db.prepare("SELECT labels FROM bugs WHERE labels != ''").all().forEach((r) => r.labels.split(',').forEach((l) => set.add(l)));
  res.json([...set].sort());
});

function validateBugFields(body, partial) {
  const out = {};
  const str = (k, max) => {
    if (body[k] === undefined) return;
    if (typeof body[k] !== 'string' || body[k].length > max) throw new Error(`${k} must be text up to ${max} characters`);
    out[k] = body[k];
  };
  str('title', 200); str('description', 10000); str('steps_to_reproduce', 10000);
  if (!partial && !(out.title && out.title.trim())) throw new Error('title is required');
  if (partial && out.title !== undefined && !out.title.trim()) throw new Error('title cannot be empty');
  const oneOf = (k, list) => {
    if (body[k] === undefined) return;
    if (!list.includes(body[k])) throw new Error(`${k} must be one of ${list.join(', ')}`);
    out[k] = body[k];
  };
  oneOf('severity', SEVERITIES); oneOf('priority', PRIORITIES); oneOf('status', STATUSES);
  if (body.project_id !== undefined) {
    if (!db.prepare('SELECT 1 FROM projects WHERE id = ?').get(Number(body.project_id))) throw new Error('Unknown project');
    out.project_id = Number(body.project_id);
  } else if (!partial) throw new Error('project_id is required');
  if (body.assignee_id !== undefined) {
    if (body.assignee_id === null || body.assignee_id === '') out.assignee_id = null;
    else {
      if (!db.prepare('SELECT 1 FROM users WHERE id = ? AND active = 1').get(Number(body.assignee_id))) throw new Error('Unknown or deactivated assignee');
      out.assignee_id = Number(body.assignee_id);
    }
  }
  if (body.labels !== undefined) {
    const list = typeof body.labels === 'string' ? body.labels.split(',') : body.labels;
    if (!Array.isArray(list)) throw new Error('labels must be a list');
    const seen = [];
    for (const raw of list) {
      if (typeof raw !== 'string') throw new Error('labels must be text');
      const l = raw.trim().toLowerCase();
      if (!l) continue;
      if (!/^[a-z0-9][a-z0-9 _-]{0,29}$/.test(l)) throw new Error('Labels use letters, digits, spaces, - and _ (max 30 characters)');
      if (!seen.includes(l)) seen.push(l);
    }
    if (seen.length > 10) throw new Error('At most 10 labels');
    out.labels = seen.join(',');
  }
  return out;
}

const logActivity = (bugId, userId, action, field = null, oldV = null, newV = null) =>
  db.prepare('INSERT INTO activity (bug_id, user_id, action, field, old_value, new_value) VALUES (?,?,?,?,?,?)')
    .run(bugId, userId, action, field, oldV, newV);

const userName = (id) => (id == null ? 'Unassigned' : (db.prepare('SELECT name FROM users WHERE id = ?').get(id) || {}).name || 'Unknown');
const projectName = (id) => (db.prepare('SELECT name FROM projects WHERE id = ?').get(id) || {}).name || 'Unknown';
const LONG_TEXT = ['description', 'steps_to_reproduce'];

// Applies validated fields, records what changed, and (optionally) notifies. Returns the updated bug.
function applyBugUpdate(id, fields, user, { quiet = false } = {}) {
  const old = getBug(id);
  const changes = [];
  for (const k of Object.keys(fields)) {
    const before = k === 'labels' ? old.labels.join(',') : old[k];
    if (before !== fields[k]) changes.push(k);
  }
  if (!changes.length) return old;
  db.transaction(() => {
    db.prepare(`UPDATE bugs SET ${changes.map((k) => `${k} = ?`).join(', ')}, updated_at = datetime('now') WHERE id = ?`)
      .run(...changes.map((k) => fields[k]), id);
    for (const k of changes) {
      if (LONG_TEXT.includes(k)) logActivity(id, user.id, 'updated', k);
      else if (k === 'assignee_id') logActivity(id, user.id, 'updated', 'assignee', userName(old.assignee_id), userName(fields[k]));
      else if (k === 'project_id') logActivity(id, user.id, 'updated', 'project', projectName(old.project_id), projectName(fields[k]));
      else if (k === 'labels') logActivity(id, user.id, 'updated', 'labels', old.labels.join(', ') || 'none', fields[k].split(',').filter(Boolean).join(', ') || 'none');
      else logActivity(id, user.id, 'updated', k, String(old[k]).slice(0, 100), String(fields[k]).slice(0, 100));
    }
  })();
  const bug = getBug(id);
  if (!quiet) {
    if (changes.includes('status')) notify(`${keyOf(bug)} status: ${STATUS_LABELS[old.status]} -> ${STATUS_LABELS[bug.status]} (by ${user.name}). ${bug.title}${bugUrl(id)}`);
    if (changes.includes('assignee_id') && bug.assignee_id) notify(`${keyOf(bug)} assigned to ${bug.assignee_name} (by ${user.name}). ${bug.title}${bugUrl(id)}`);
  }
  return bug;
}

app.post('/api/bugs', auth, (req, res) => {
  let f;
  try { f = validateBugFields(req.body || {}, false); } catch (e) { return res.status(400).json({ error: e.message }); }
  const info = db.prepare(
    `INSERT INTO bugs (project_id, title, description, steps_to_reproduce, severity, priority, status, reporter_id, assignee_id, labels)
     VALUES (?,?,?,?,?,?,?,?,?,?)`
  ).run(f.project_id, f.title.trim(), f.description || '', f.steps_to_reproduce || '', f.severity || 'medium',
    f.priority || 'P3', f.status || 'todo', req.user.id, f.assignee_id ?? null, f.labels || '');
  logActivity(info.lastInsertRowid, req.user.id, 'created');
  const bug = getBug(info.lastInsertRowid);
  notify(`New bug ${keyOf(bug)} [${bug.severity}, ${bug.priority}] by ${req.user.name}: ${bug.title}${bug.assignee_name ? ` (assigned to ${bug.assignee_name})` : ''}${bugUrl(bug.id)}`);
  res.status(201).json(bug);
});

// Bulk update: status, severity, priority and/or assignee for up to 200 bugs.
app.post('/api/bugs/bulk', auth, (req, res) => {
  const { ids } = req.body || {};
  if (!Array.isArray(ids) || !ids.length || ids.length > 200 || !ids.every(Number.isInteger)) {
    return res.status(400).json({ error: 'ids must be a list of 1-200 bug ids' });
  }
  const picked = {};
  for (const k of ['status', 'severity', 'priority', 'assignee_id']) if (req.body[k] !== undefined) picked[k] = req.body[k];
  if (!Object.keys(picked).length) return res.status(400).json({ error: 'Nothing to update' });
  let f;
  try { f = validateBugFields(picked, true); } catch (e) { return res.status(400).json({ error: e.message }); }
  const existing = ids.filter((id) => db.prepare('SELECT 1 FROM bugs WHERE id = ?').get(id));
  db.transaction(() => existing.forEach((id) => applyBugUpdate(id, { ...f }, req.user, { quiet: true })))();
  if (existing.length) notify(`${req.user.name} updated ${existing.length} bug${existing.length === 1 ? '' : 's'} in bulk (${Object.keys(f).join(', ')})`);
  res.json({ updated: existing.length });
});

app.get('/api/bugs/:id', auth, (req, res) => {
  const bug = getBug(Number(req.params.id));
  if (!bug) return res.status(404).json({ error: 'Not found' });
  bug.comments = db.prepare(
    `SELECT c.id, c.body, c.created_at, c.edited_at, c.author_id, u.name AS author_name
     FROM comments c JOIN users u ON u.id = c.author_id WHERE c.bug_id = ? ORDER BY c.id`
  ).all(bug.id);
  bug.attachments = db.prepare('SELECT id, filename, mime, created_at FROM attachments WHERE bug_id = ? ORDER BY id').all(bug.id);
  bug.activity = db.prepare(
    `SELECT a.id, a.action, a.field, a.old_value, a.new_value, a.created_at, u.name AS user_name
     FROM activity a LEFT JOIN users u ON u.id = a.user_id WHERE a.bug_id = ? ORDER BY a.id DESC LIMIT 200`
  ).all(bug.id);
  res.json(bug);
});

app.patch('/api/bugs/:id', auth, (req, res) => {
  const id = Number(req.params.id);
  if (!db.prepare('SELECT 1 FROM bugs WHERE id = ?').get(id)) return res.status(404).json({ error: 'Not found' });
  let f;
  try { f = validateBugFields(req.body || {}, true); } catch (e) { return res.status(400).json({ error: e.message }); }
  if (f.title !== undefined) f.title = f.title.trim();
  if (!Object.keys(f).length) return res.status(400).json({ error: 'No valid fields to update' });
  res.json(applyBugUpdate(id, f, req.user));
});

app.delete('/api/bugs/:id', auth, adminOnly, (req, res) => {
  const id = Number(req.params.id);
  const files = db.prepare('SELECT stored_name FROM attachments WHERE bug_id = ?').all(id);
  db.prepare('DELETE FROM bugs WHERE id = ?').run(id);
  files.forEach((f) => fs.rm(path.join(UPLOAD_DIR, f.stored_name), { force: true }, () => {}));
  res.json({ ok: true });
});

// ---------- comments ----------
const COMMENT_SELECT = `SELECT c.id, c.body, c.created_at, c.edited_at, c.author_id, u.name AS author_name
  FROM comments c JOIN users u ON u.id = c.author_id`;
const validComment = (body) => typeof body === 'string' && body.trim() && body.length <= 5000;

app.post('/api/bugs/:id/comments', auth, (req, res) => {
  const id = Number(req.params.id);
  if (!db.prepare('SELECT 1 FROM bugs WHERE id = ?').get(id)) return res.status(404).json({ error: 'Not found' });
  const body = req.body && req.body.body;
  if (!validComment(body)) return res.status(400).json({ error: 'Comment must be 1-5000 characters' });
  const info = db.prepare('INSERT INTO comments (bug_id, author_id, body) VALUES (?,?,?)').run(id, req.user.id, body.trim());
  db.prepare("UPDATE bugs SET updated_at = datetime('now') WHERE id = ?").run(id);
  logActivity(id, req.user.id, 'commented');
  const bug = getBug(id);
  notify(`${req.user.name} commented on ${keyOf(bug)}: ${body.trim().slice(0, 200)}${body.trim().length > 200 ? '...' : ''}${bugUrl(id)}`);
  res.status(201).json(db.prepare(`${COMMENT_SELECT} WHERE c.id = ?`).get(info.lastInsertRowid));
});

// Authors can edit or delete their own comments; admins can do either on any comment.
function ownComment(req, res, next) {
  const c = db.prepare('SELECT id, author_id FROM comments WHERE id = ?').get(Number(req.params.id));
  if (!c) return res.status(404).json({ error: 'Not found' });
  if (c.author_id !== req.user.id && req.user.role !== 'admin') return res.status(403).json({ error: 'You can only change your own comments' });
  req.comment = c;
  next();
}
app.patch('/api/comments/:id', auth, ownComment, (req, res) => {
  const body = req.body && req.body.body;
  if (!validComment(body)) return res.status(400).json({ error: 'Comment must be 1-5000 characters' });
  db.prepare("UPDATE comments SET body = ?, edited_at = datetime('now') WHERE id = ?").run(body.trim(), req.comment.id);
  res.json(db.prepare(`${COMMENT_SELECT} WHERE c.id = ?`).get(req.comment.id));
});
app.delete('/api/comments/:id', auth, ownComment, (req, res) => {
  db.prepare('DELETE FROM comments WHERE id = ?').run(req.comment.id);
  res.json({ ok: true });
});

// ---------- attachments ----------
const upload = multer({
  storage: multer.diskStorage({
    destination: UPLOAD_DIR,
    filename: (req, file, cb) => cb(null, crypto.randomBytes(16).toString('hex') + (IMAGE_TYPES[file.mimetype] || '')),
  }),
  limits: { fileSize: 5 * 1024 * 1024, files: 1 },
  fileFilter: (req, file, cb) => (IMAGE_TYPES[file.mimetype] ? cb(null, true) : cb(new Error('Only PNG, JPEG, GIF or WebP images are allowed'))),
});

app.post('/api/bugs/:id/attachments', auth, (req, res) => {
  const id = Number(req.params.id);
  if (!db.prepare('SELECT 1 FROM bugs WHERE id = ?').get(id)) return res.status(404).json({ error: 'Not found' });
  upload.single('file')(req, res, (err) => {
    if (err) return res.status(400).json({ error: err.code === 'LIMIT_FILE_SIZE' ? 'File too large (max 5 MB)' : err.message });
    if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
    const name = path.basename(req.file.originalname).slice(0, 120);
    const info = db.prepare('INSERT INTO attachments (bug_id, filename, stored_name, mime, uploaded_by) VALUES (?,?,?,?,?)')
      .run(id, name, req.file.filename, req.file.mimetype, req.user.id);
    db.prepare("UPDATE bugs SET updated_at = datetime('now') WHERE id = ?").run(id);
    logActivity(id, req.user.id, 'attached', 'screenshot', null, name);
    res.status(201).json({ id: info.lastInsertRowid, filename: name, mime: req.file.mimetype });
  });
});

app.get('/api/attachments/:id', auth, (req, res) => {
  const a = db.prepare('SELECT * FROM attachments WHERE id = ?').get(Number(req.params.id));
  if (!a) return res.status(404).json({ error: 'Not found' });
  res.set('X-Content-Type-Options', 'nosniff');
  res.type(a.mime).sendFile(path.join(UPLOAD_DIR, a.stored_name));
});

// ---------- dashboard ----------
app.get('/api/stats', auth, (req, res) => {
  const project = req.query.project ? Number(req.query.project) : null;
  const pw = project ? 'AND b.project_id = ?' : '';
  const pp = project ? [project] : [];
  const ACTIVE = "b.status != 'done'";
  const byStatus = db.prepare(`SELECT b.status, COUNT(*) AS count FROM bugs b WHERE 1=1 ${pw} GROUP BY b.status`).all(...pp);
  const bySeverity = db.prepare(`SELECT b.severity, COUNT(*) AS count FROM bugs b WHERE ${ACTIVE} ${pw} GROUP BY b.severity`).all(...pp);
  const byAssignee = db.prepare(
    `SELECT COALESCE(a.name, 'Unassigned') AS name, COUNT(*) AS count FROM bugs b LEFT JOIN users a ON a.id = b.assignee_id
     WHERE ${ACTIVE} ${pw} GROUP BY b.assignee_id ORDER BY count DESC LIMIT 15`).all(...pp);
  const byProject = db.prepare(
    `SELECT p.key, p.name, b.status, COUNT(*) AS count FROM bugs b JOIN projects p ON p.id = b.project_id
     WHERE 1=1 ${pw} GROUP BY p.id, b.status`).all(...pp);
  const since = "date('now','-13 days')";
  const created = db.prepare(`SELECT date(b.created_at) AS day, COUNT(*) AS count FROM bugs b WHERE date(b.created_at) >= ${since} ${pw} GROUP BY day`).all(...pp);
  const resolved = db.prepare(
    `SELECT date(a.created_at) AS day, COUNT(DISTINCT a.bug_id) AS count FROM activity a JOIN bugs b ON b.id = a.bug_id
     WHERE a.field = 'status' AND a.new_value = 'done' AND date(a.created_at) >= ${since} ${pw} GROUP BY day`).all(...pp);
  const days = [];
  for (let i = 13; i >= 0; i--) {
    const day = new Date(Date.now() - i * 86400000).toISOString().slice(0, 10);
    days.push({ day, created: (created.find((r) => r.day === day) || {}).count || 0, resolved: (resolved.find((r) => r.day === day) || {}).count || 0 });
  }
  res.json({ byStatus, bySeverity, byAssignee, byProject, days });
});

// ---------- backups ----------
// Consistent online snapshots of the SQLite file (safe while the app is running).
// Screenshots live in DATA_DIR/uploads and are not part of the .db file: back that folder up too (e.g. disk snapshots).
const BACKUP_KEEP = process.env.BACKUP_KEEP === undefined ? 7 : Number(process.env.BACKUP_KEEP);
const isBackup = (n) => /^bugtracker-\d{17}\.db$/.test(n);
const listBackups = () => fs.readdirSync(BACKUP_DIR).filter(isBackup).sort().reverse()
  .map((name) => { const s = fs.statSync(path.join(BACKUP_DIR, name)); return { name, size: s.size, created: s.mtime.toISOString() }; });

async function makeBackup() {
  const stamp = new Date().toISOString().replace(/\D/g, '').slice(0, 17);
  const file = path.join(BACKUP_DIR, `bugtracker-${stamp}.db`);
  await db.backup(file);
  listBackups().slice(Math.max(BACKUP_KEEP, 1)).forEach((b) => fs.rmSync(path.join(BACKUP_DIR, b.name), { force: true }));
  return file;
}
async function backupIfDue() {
  if (!(BACKUP_KEEP > 0)) return;
  const newest = listBackups()[0];
  if (newest && Date.now() - new Date(newest.created).getTime() < 23 * 3600 * 1000) return;
  try { await makeBackup(); console.log('Database backup created'); } catch (e) { console.error('Backup failed:', e.message); }
}

app.get('/api/admin/backups', auth, adminOnly, (req, res) => res.json({ keep: BACKUP_KEEP, backups: listBackups() }));
app.get('/api/admin/backup', auth, adminOnly, async (req, res, next) => {
  const tmp = path.join(BACKUP_DIR, `download-${crypto.randomBytes(6).toString('hex')}.db`);
  try {
    await db.backup(tmp);
    res.download(tmp, `bugtracker-${new Date().toISOString().slice(0, 10)}.db`, () => fs.rm(tmp, { force: true }, () => {}));
  } catch (e) { fs.rm(tmp, { force: true }, () => {}); next(e); }
});

// ---------- fallbacks ----------
app.use('/api', (req, res) => res.status(404).json({ error: 'Not found' }));
// Bug deep links (/bugs/123) serve the single-page app.
app.get('*', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));

app.use((err, req, res, next) => {
  if (err.type === 'entity.parse.failed' || err.type === 'entity.too.large') return res.status(400).json({ error: 'Invalid request body' });
  console.error(err);
  res.status(500).json({ error: 'Server error' });
});

function start(port) {
  // purge expired sessions hourly and take a daily backup
  setInterval(() => {
    db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(Date.now());
    for (const key of failures.keys()) if (!recent(key).length) failures.delete(key);
    backupIfDue();
  }, 3600 * 1000).unref();
  setTimeout(backupIfDue, 30 * 1000).unref();
  return app.listen(port, () => console.log(`Bug tracker running on http://localhost:${port}`));
}

if (require.main === module) start(process.env.PORT || 3000);
module.exports = { app, start, makeBackup };
