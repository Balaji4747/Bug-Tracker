// Run with: npm test  (uses a throwaway database in the OS temp folder)
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bugtracker-test-'));
process.env.DATA_DIR = tmp;
process.env.ADMIN_EMAIL = 'admin@test.local';
process.env.ADMIN_PASSWORD = 'admin-test-password';
process.env.BACKUP_KEEP = '3';
delete process.env.WEBHOOK_URL;
const { start, makeBackup } = require('../server');

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
let server, base;

function client() {
  let cookie = '';
  return async (method, url, body) => {
    const headers = {};
    if (cookie) headers.cookie = cookie;
    let payload;
    if (body instanceof FormData) payload = body;
    else if (body !== undefined) { headers['content-type'] = 'application/json'; payload = JSON.stringify(body); }
    const res = await fetch(base + url, { method, headers, body: payload });
    const sc = res.headers.getSetCookie();
    if (sc.length) cookie = sc.map((c) => c.split(';')[0]).join('; ');
    const isJson = (res.headers.get('content-type') || '').includes('json');
    return { status: res.status, headers: res.headers, data: isJson ? await res.json() : await res.text() };
  };
}

let admin, dev, devUser, project;

test.before(async () => {
  server = start(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
  admin = client();
  assert.equal((await admin('POST', '/api/login', { email: 'admin@test.local', password: 'admin-test-password' })).status, 200);
  project = (await admin('POST', '/api/projects', { name: 'Test Project', key: 'tst' })).data;
  devUser = (await admin('POST', '/api/users', { name: 'Dev One', email: 'dev@test.local', password: 'dev-password-1' })).data;
  dev = client();
  assert.equal((await dev('POST', '/api/login', { email: 'dev@test.local', password: 'dev-password-1' })).status, 200);
});
test.after(() => { server.close(); try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* db still open on Windows */ } });

test('unauthenticated requests are rejected, health and config are public', async () => {
  const anon = client();
  assert.equal((await anon('GET', '/api/bugs')).status, 401);
  assert.equal((await anon('GET', '/api/bugs.csv')).status, 401);
  assert.equal((await anon('GET', '/healthz')).status, 200);
  assert.equal((await anon('GET', '/api/config')).data.name, 'BugTracker');
});

test('members cannot do admin things', async () => {
  assert.equal((await dev('POST', '/api/users', { name: 'x', email: 'x@x.io', password: 'password1' })).status, 403);
  assert.equal((await dev('POST', '/api/projects', { name: 'x', key: 'xx' })).status, 403);
  assert.equal((await dev('GET', '/api/admin/backup')).status, 403);
  assert.equal((await dev('PATCH', `/api/users/${devUser.id}`, { role: 'admin' })).status, 403);
});

test('bug lifecycle records activity and validates input', async () => {
  const bad = await dev('POST', '/api/bugs', { project_id: project.id, title: 'x', severity: 'nope' });
  assert.equal(bad.status, 400);
  const created = (await dev('POST', '/api/bugs', { project_id: project.id, title: 'Login fails', description: 'boom', labels: 'UI, Payments, ui' })).data;
  assert.deepEqual(created.labels, ['ui', 'payments']);
  const upd = await dev('PATCH', `/api/bugs/${created.id}`, { status: 'in_progress', assignee_id: devUser.id, severity: 'high' });
  assert.equal(upd.data.status, 'in_progress');
  const same = await dev('PATCH', `/api/bugs/${created.id}`, { status: 'in_progress' });
  assert.equal(same.status, 200);
  const detail = (await dev('GET', `/api/bugs/${created.id}`)).data;
  const fields = detail.activity.map((a) => a.field || a.action);
  assert.ok(fields.includes('created') && fields.includes('status') && fields.includes('assignee') && fields.includes('severity'));
  assert.equal(detail.activity.filter((a) => a.field === 'status').length, 1, 'no-op update must not log activity');
  assert.equal((await dev('PATCH', `/api/bugs/${created.id}`, { labels: 'bad!label' })).status, 400);
  assert.equal((await dev('DELETE', `/api/bugs/${created.id}`)).status, 403);
});

test('all 8 workflow statuses are accepted, old ones are not, new bugs start at To Do', async () => {
  const bug = (await dev('POST', '/api/bugs', { project_id: project.id, title: 'status walk' })).data;
  assert.equal(bug.status, 'todo');
  for (const s of ['blocked', 'up_next', 'in_progress', 'in_review', 'reopened', 'ready_for_qa', 'done', 'todo']) {
    assert.equal((await dev('PATCH', `/api/bugs/${bug.id}`, { status: s })).data.status, s);
  }
  for (const s of ['open', 'resolved', 'closed', 'nonsense']) assert.equal((await dev('PATCH', `/api/bugs/${bug.id}`, { status: s })).status, 400);
});

test('filters: label, assignee, text search, escaping', async () => {
  await dev('POST', '/api/bugs', { project_id: project.id, title: '100% broken_thing', labels: 'checkout' });
  assert.equal((await dev('GET', '/api/bugs?label=checkout')).data.length, 1);
  assert.equal((await dev('GET', '/api/bugs?label=check')).data.length, 0, 'label match is exact');
  assert.equal((await dev('GET', '/api/bugs?q=100%25')).data.length, 1);
  assert.equal((await dev('GET', '/api/bugs?q=%25')).data.length, 1, '% is matched literally, not as wildcard');
  assert.ok((await dev('GET', `/api/bugs?assignee=${devUser.id}`)).data.length >= 1);
  assert.ok((await dev('GET', '/api/labels')).data.includes('checkout'));
});

test('bulk update changes many bugs and logs each', async () => {
  const a = (await dev('POST', '/api/bugs', { project_id: project.id, title: 'bulk a' })).data;
  const b = (await dev('POST', '/api/bugs', { project_id: project.id, title: 'bulk b' })).data;
  const r = await dev('POST', '/api/bugs/bulk', { ids: [a.id, b.id, 99999], status: 'done', assignee_id: devUser.id });
  assert.equal(r.data.updated, 2);
  assert.equal((await dev('GET', `/api/bugs/${b.id}`)).data.status, 'done');
  assert.equal((await dev('POST', '/api/bugs/bulk', { ids: [a.id], status: 'bogus' })).status, 400);
  assert.equal((await dev('POST', '/api/bugs/bulk', { ids: [], status: 'open' })).status, 400);
  assert.equal((await dev('POST', '/api/bugs/bulk', { ids: [a.id] })).status, 400);
});

test('CSV export neutralises spreadsheet formulas and honours filters', async () => {
  await dev('POST', '/api/bugs', { project_id: project.id, title: '=HYPERLINK("http://evil","x")', description: 'a,b\n"c"' });
  const res = await dev('GET', '/api/bugs.csv');
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-disposition'), /attachment/);
  assert.ok(res.data.includes(`"'=HYPERLINK(""http://evil"",""x"")"`), 'formula cell prefixed with a quote');
  assert.ok(res.data.split('\r\n')[0].startsWith('Key,Title'));
  const filtered = await dev('GET', '/api/bugs.csv?label=checkout');
  assert.equal(filtered.data.trim().split('\r\n').length, 2);
});

test('comments: authors and admins can edit/delete, others cannot', async () => {
  const bug = (await dev('POST', '/api/bugs', { project_id: project.id, title: 'comment target' })).data;
  const c = (await dev('POST', `/api/bugs/${bug.id}/comments`, { body: 'first' })).data;
  const other = client();
  await admin('POST', '/api/users', { name: 'Dev Two', email: 'dev2@test.local', password: 'dev-password-2' });
  await other('POST', '/api/login', { email: 'dev2@test.local', password: 'dev-password-2' });
  assert.equal((await other('PATCH', `/api/comments/${c.id}`, { body: 'hacked' })).status, 403);
  assert.equal((await other('DELETE', `/api/comments/${c.id}`)).status, 403);
  const edited = await dev('PATCH', `/api/comments/${c.id}`, { body: 'edited' });
  assert.equal(edited.data.body, 'edited');
  assert.ok(edited.data.edited_at);
  assert.equal((await dev('PATCH', `/api/comments/${c.id}`, { body: '  ' })).status, 400);
  assert.equal((await admin('DELETE', `/api/comments/${c.id}`)).status, 200);
  assert.equal((await dev('GET', `/api/bugs/${bug.id}`)).data.comments.length, 0);
});

test('screenshots: images accepted, other types rejected, logged in activity', async () => {
  const bug = (await dev('POST', '/api/bugs', { project_id: project.id, title: 'shots' })).data;
  const ok = new FormData(); ok.append('file', new Blob([PNG], { type: 'image/png' }), 'shot.png');
  const up = await dev('POST', `/api/bugs/${bug.id}/attachments`, ok);
  assert.equal(up.status, 201);
  const txt = new FormData(); txt.append('file', new Blob(['hi'], { type: 'text/plain' }), 'a.txt');
  assert.equal((await dev('POST', `/api/bugs/${bug.id}/attachments`, txt)).status, 400);
  assert.equal((await dev('GET', `/api/attachments/${up.data.id}`)).status, 200);
  assert.equal((await client()('GET', `/api/attachments/${up.data.id}`)).status, 401);
  assert.ok((await dev('GET', `/api/bugs/${bug.id}`)).data.activity.some((a) => a.action === 'attached'));
});

test('stats endpoint returns counts and a 14 day trend', async () => {
  const s = (await dev('GET', '/api/stats')).data;
  assert.equal(s.days.length, 14);
  assert.ok(s.byStatus.reduce((a, r) => a + r.count, 0) >= 5);
  assert.ok(s.byProject.some((r) => r.key === 'TST'));
  assert.ok(s.days.some((d) => d.created > 0));
  assert.ok(s.days.some((d) => d.resolved > 0));
});

test('deactivated users are signed out, cannot log in, and cannot be assigned', async () => {
  const u = (await admin('POST', '/api/users', { name: 'Leaver', email: 'leaver@test.local', password: 'leaver-pass-1' })).data;
  const lc = client();
  await lc('POST', '/api/login', { email: 'leaver@test.local', password: 'leaver-pass-1' });
  assert.equal((await lc('GET', '/api/me')).status, 200);
  assert.equal((await admin('PATCH', `/api/users/${u.id}`, { active: false })).data.active, 0);
  assert.equal((await lc('GET', '/api/me')).status, 401, 'existing session dies');
  const again = await client()('POST', '/api/login', { email: 'leaver@test.local', password: 'leaver-pass-1' });
  assert.equal(again.status, 403);
  const bug = (await dev('POST', '/api/bugs', { project_id: project.id, title: 'assign test' })).data;
  assert.equal((await dev('PATCH', `/api/bugs/${bug.id}`, { assignee_id: u.id })).status, 400);
  assert.equal((await admin('PATCH', `/api/users/${u.id}`, { active: true })).data.active, 1);
  assert.equal((await client()('POST', '/api/login', { email: 'leaver@test.local', password: 'leaver-pass-1' })).status, 200);
});

test('admins cannot demote or deactivate themselves', async () => {
  const me = (await admin('GET', '/api/me')).data;
  assert.equal((await admin('PATCH', `/api/users/${me.id}`, { active: false })).status, 400);
  assert.equal((await admin('PATCH', `/api/users/${me.id}`, { role: 'member' })).status, 400);
});

test('own password change and admin reset', async () => {
  const c = client();
  await admin('POST', '/api/users', { name: 'Pw User', email: 'pw@test.local', password: 'first-pass-1' });
  await c('POST', '/api/login', { email: 'pw@test.local', password: 'first-pass-1' });
  assert.equal((await c('POST', '/api/me/password', { current_password: 'wrong-pass', new_password: 'second-pass-2' })).status, 403);
  assert.equal((await c('POST', '/api/me/password', { current_password: 'first-pass-1', new_password: 'short' })).status, 400);
  assert.equal((await c('POST', '/api/me/password', { current_password: 'first-pass-1', new_password: 'second-pass-2' })).status, 200);
  assert.equal((await client()('POST', '/api/login', { email: 'pw@test.local', password: 'first-pass-1' })).status, 401);
  assert.equal((await client()('POST', '/api/login', { email: 'pw@test.local', password: 'second-pass-2' })).status, 200);
  const list = (await admin('GET', '/api/users')).data;
  const id = list.find((x) => x.email === 'pw@test.local').id;
  assert.equal((await admin('POST', `/api/users/${id}/password`, { new_password: 'third-pass-3' })).status, 200);
  assert.equal((await dev('POST', `/api/users/${id}/password`, { new_password: 'hijack-pass-1' })).status, 403);
});

test('backups: admin download is a valid SQLite file, scheduled backup is kept and pruned', async () => {
  const res = await fetch(base + '/api/admin/backup', { headers: { cookie: await cookieOf(admin) } });
  assert.equal(res.status, 200);
  const buf = Buffer.from(await res.arrayBuffer());
  assert.equal(buf.subarray(0, 15).toString(), 'SQLite format 3');
  for (let i = 0; i < 5; i++) await makeBackup();
  const list = (await admin('GET', '/api/admin/backups')).data;
  assert.equal(list.backups.length, 3, 'BACKUP_KEEP=3 prunes older snapshots');
  assert.ok(fs.readdirSync(path.join(tmp, 'backups')).every((n) => !n.startsWith('download-')), 'temp download files are cleaned up');
});
// helper: log in again to read the raw cookie for a raw fetch
async function cookieOf() {
  const res = await fetch(base + '/api/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'admin@test.local', password: 'admin-test-password' }) });
  return res.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
}

test('webhook notifications fire for create, assign, status and comment, and stay silent when unset', async () => {
  const got = [];
  const hook = http.createServer((req, res) => { let b = ''; req.on('data', (d) => { b += d; }); req.on('end', () => { got.push(JSON.parse(b)); res.end('ok'); }); });
  await new Promise((r) => hook.listen(0, '127.0.0.1', r));
  process.env.WEBHOOK_URL = `http://127.0.0.1:${hook.address().port}/hook`;
  process.env.APP_URL = 'https://bugs.example.com/';
  const bug = (await dev('POST', '/api/bugs', { project_id: project.id, title: 'hooked', severity: 'critical' })).data;
  await dev('PATCH', `/api/bugs/${bug.id}`, { status: 'done', assignee_id: devUser.id });
  await dev('POST', `/api/bugs/${bug.id}/comments`, { body: 'looking into it' });
  await new Promise((r) => setTimeout(r, 300));
  delete process.env.WEBHOOK_URL;
  hook.close();
  const texts = got.map((g) => g.text);
  assert.equal(texts.length, 4);
  assert.ok(texts[0].startsWith('New bug TST-') && texts[0].includes('critical'));
  assert.ok(texts.some((t) => t.includes('status: To Do -> Done')));
  assert.ok(texts.some((t) => t.includes('assigned to Dev One')));
  assert.ok(texts.some((t) => t.includes('commented') && t.includes('https://bugs.example.com/bugs/')));
  const before = got.length;
  await dev('POST', '/api/bugs', { project_id: project.id, title: 'quiet' });
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(got.length, before);
});

test('malformed JSON gets a 400, not a 500', async () => {
  const res = await fetch(base + '/api/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{oops' });
  assert.equal(res.status, 400);
});

test('migration: a database in the old 4-status format is upgraded without losing data', async () => {
  const { spawnSync } = require('child_process');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bugtracker-mig-'));
  const script = `
    const Database = require('better-sqlite3');
    const old = new Database(process.env.DATA_DIR + '/bugtracker.db');
    old.exec(\`
      CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, email TEXT NOT NULL UNIQUE, password_hash TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'member', created_at TEXT NOT NULL DEFAULT (datetime('now')));
      CREATE TABLE projects (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, key TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL DEFAULT (datetime('now')));
      CREATE TABLE bugs (id INTEGER PRIMARY KEY AUTOINCREMENT, project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE, title TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', steps_to_reproduce TEXT NOT NULL DEFAULT '', severity TEXT NOT NULL DEFAULT 'medium', priority TEXT NOT NULL DEFAULT 'P3', status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','in_progress','resolved','closed')), reporter_id INTEGER NOT NULL REFERENCES users(id), assignee_id INTEGER, created_at TEXT NOT NULL DEFAULT (datetime('now')), updated_at TEXT NOT NULL DEFAULT (datetime('now')));
      CREATE TABLE comments (id INTEGER PRIMARY KEY AUTOINCREMENT, bug_id INTEGER NOT NULL REFERENCES bugs(id) ON DELETE CASCADE, author_id INTEGER NOT NULL REFERENCES users(id), body TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT (datetime('now')));
      INSERT INTO users (name,email,password_hash) VALUES ('U','u@x.io','h');
      INSERT INTO projects (name,key) VALUES ('P','PP');
      INSERT INTO bugs (project_id,title,status,reporter_id) VALUES (1,'a','open',1),(1,'b','in_progress',1),(1,'c','resolved',1),(1,'d','closed',1);
      INSERT INTO comments (bug_id,author_id,body) VALUES (3,1,'keep me');
    \`);
    old.close();
    const { db } = require('./db');
    const out = {
      statuses: db.prepare('SELECT status FROM bugs ORDER BY id').all().map((r) => r.status),
      comments: db.prepare('SELECT body FROM comments').all().length,
      labelsCol: db.prepare('PRAGMA table_info(bugs)').all().some((c) => c.name === 'labels'),
    };
    db.prepare("INSERT INTO bugs (project_id,title,status,reporter_id) VALUES (1,'new','in_review',1)").run();
    console.log(JSON.stringify(out));
  `;
  const r = spawnSync(process.execPath, ['-e', script], { cwd: path.join(__dirname, '..'), env: { ...process.env, DATA_DIR: dir }, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout.trim().split('\n').pop());
  assert.deepEqual(out.statuses, ['todo', 'in_progress', 'done', 'done']);
  assert.equal(out.comments, 1, 'child rows survive the table rebuild');
  assert.ok(out.labelsCol);
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
});

// Keep last: it deliberately trips the failed-login throttle for this IP.
test('login throttle blocks after 10 failures but never counts successes', async () => {
  const c = client();
  for (let i = 0; i < 12; i++) assert.equal((await c('POST', '/api/login', { email: 'dev@test.local', password: 'dev-password-1' })).status, 200);
  // earlier tests already recorded a failure or two from this same IP, so allow for that
  let rejected = 0, status;
  while ((status = (await c('POST', '/api/login', { email: 'dev@test.local', password: 'nope-nope' })).status) === 401) rejected++;
  assert.equal(status, 429);
  assert.ok(rejected >= 7 && rejected <= 10, `blocked after ${rejected} failures`);
  assert.equal((await c('POST', '/api/login', { email: 'dev@test.local', password: 'dev-password-1' })).status, 429, 'blocked even with the right password');
});
