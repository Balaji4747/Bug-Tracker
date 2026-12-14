const path = require('path');
const fs = require('fs');
const Database = require('better-sqlite3');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(path.join(DATA_DIR, 'uploads'), { recursive: true });

const db = new Database(path.join(DATA_DIR, 'bugtracker.db'));
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('admin','member')),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS projects (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  key TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS bugs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  steps_to_reproduce TEXT NOT NULL DEFAULT '',
  severity TEXT NOT NULL DEFAULT 'medium' CHECK (severity IN ('low','medium','high','critical')),
  priority TEXT NOT NULL DEFAULT 'P3' CHECK (priority IN ('P1','P2','P3','P4')),
  status TEXT NOT NULL DEFAULT 'todo' CHECK (status IN ('todo','blocked','up_next','in_progress','in_review','reopened','ready_for_qa','done')),
  reporter_id INTEGER NOT NULL REFERENCES users(id),
  assignee_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_bugs_status ON bugs(status);
CREATE INDEX IF NOT EXISTS idx_bugs_project ON bugs(project_id);
CREATE TABLE IF NOT EXISTS comments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  bug_id INTEGER NOT NULL REFERENCES bugs(id) ON DELETE CASCADE,
  author_id INTEGER NOT NULL REFERENCES users(id),
  body TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS attachments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  bug_id INTEGER NOT NULL REFERENCES bugs(id) ON DELETE CASCADE,
  filename TEXT NOT NULL,
  stored_name TEXT NOT NULL,
  mime TEXT NOT NULL,
  uploaded_by INTEGER NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS activity (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  bug_id INTEGER NOT NULL REFERENCES bugs(id) ON DELETE CASCADE,
  user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  action TEXT NOT NULL,
  field TEXT,
  old_value TEXT,
  new_value TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_activity_bug ON activity(bug_id);
`);

// Migration: the original 4-status workflow (open/in_progress/resolved/closed) became 8 statuses.
// SQLite cannot alter a CHECK constraint, so the bugs table is rebuilt. Foreign keys are switched off meanwhile
// so child rows (comments, attachments, activity) are not cascade-deleted.
const bugsSql = (db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='bugs'").get() || {}).sql || '';
if (bugsSql.includes("'resolved'")) {
  const STATUS_MAP = "CASE status WHEN 'open' THEN 'todo' WHEN 'resolved' THEN 'done' WHEN 'closed' THEN 'done' ELSE status END";
  db.pragma('foreign_keys = OFF');
  db.transaction(() => {
    db.exec(bugsSql.replace('CREATE TABLE bugs', 'CREATE TABLE bugs_new').replace('CREATE TABLE "bugs"', 'CREATE TABLE bugs_new')
      .replace(/status TEXT NOT NULL DEFAULT 'open' CHECK \(status IN \([^)]*\)\)/,
        "status TEXT NOT NULL DEFAULT 'todo' CHECK (status IN ('todo','blocked','up_next','in_progress','in_review','reopened','ready_for_qa','done'))"));
    const cols = db.prepare('PRAGMA table_info(bugs)').all().map((c) => c.name);
    db.exec(`INSERT INTO bugs_new (${cols.join(',')}) SELECT ${cols.map((c) => (c === 'status' ? STATUS_MAP : c)).join(',')} FROM bugs`);
    db.exec('DROP TABLE bugs; ALTER TABLE bugs_new RENAME TO bugs;');
    db.exec('CREATE INDEX IF NOT EXISTS idx_bugs_status ON bugs(status); CREATE INDEX IF NOT EXISTS idx_bugs_project ON bugs(project_id);');
    for (const col of ['old_value', 'new_value']) {
      db.exec(`UPDATE activity SET ${col} = CASE ${col} WHEN 'open' THEN 'todo' WHEN 'resolved' THEN 'done' WHEN 'closed' THEN 'done' ELSE ${col} END WHERE field = 'status'`);
    }
  })();
  db.pragma('foreign_keys = ON');
  if (db.pragma('foreign_key_check').length) throw new Error('Status migration left broken references');
}

// Lightweight migrations for databases created by earlier versions.
function addColumn(table, column, ddl) {
  if (!db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
  }
}
addColumn('users', 'active', 'INTEGER NOT NULL DEFAULT 1');
addColumn('bugs', 'labels', "TEXT NOT NULL DEFAULT ''");
addColumn('comments', 'edited_at', 'TEXT');

module.exports = { db, DATA_DIR };
