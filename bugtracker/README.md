# Bug Tracker

A small Jira-style bug tracker: projects, bugs with severity/priority/status, assignees, labels, comments, screenshots, a Kanban board, a bulk-edit list with CSV export, a dashboard, activity history, optional Slack/Discord notifications, daily backups, and light/dark themes.

Stack: Node 20, Express, SQLite (`better-sqlite3`), plain HTML/JS frontend (SortableJS for drag and drop).

## Run locally

```
cp .env.example .env      # then edit ADMIN_EMAIL and ADMIN_PASSWORD
npm install
# load the env vars (PowerShell example)
$env:ADMIN_EMAIL="you@company.com"; $env:ADMIN_PASSWORD="a-long-password"; npm start
```

Open http://localhost:3000 and sign in. The admin account is created only when the database is empty.

If `npm install` fails building `better-sqlite3` on Windows, run `npm install --ignore-scripts` and then `node node_modules/prebuild-install/bin.js` inside `node_modules/better-sqlite3`.

## First-time setup (admin)
1. Sign in, open **Admin**.
2. Create a project (name + short key such as `PBF`).
3. Add your devs under **Team members** with a temporary password (min 8 chars) and ask them to use it to sign in.

## Share with the dev team
- Host it (below) and send the URL. Each dev signs in with the account you created.
- Every bug has a stable link (`/bugs/12`). Open a bug and use **Copy link** or **Copy as Markdown** to paste into chat, a PR or an email.

## Deploy
Any host that runs a container or Node works (Render, Railway, Fly, an internal server).

**Render (blueprint included):** push this folder to a Git repo, choose New > Blueprint, and fill in `ADMIN_EMAIL` and `ADMIN_PASSWORD` when asked. `render.yaml` sets the persistent disk, HTTPS cookie and proxy settings, and the `/healthz` health check. A persistent disk needs a paid instance type.

**Any container host:**
```
docker build -t bugtracker .
docker run -p 3000:3000 -v bugtracker-data:/data \
  -e ADMIN_EMAIL=you@company.com -e ADMIN_PASSWORD=... -e COOKIE_SECURE=true bugtracker
```
On Railway or Fly, create a volume mounted at `/data` and set the same env vars.

Required for a real deployment:
- Serve over HTTPS and set `COOKIE_SECURE=true`.
- Mount a **persistent disk** at `DATA_DIR` (`/data` in Docker). It holds the SQLite file, uploaded screenshots and backups.
- Set `TRUST_PROXY=1` if the host puts a reverse proxy in front of the app.
- Set `ADMIN_PASSWORD` through the host's secret settings, not in the repo. After first login, change it on the Account page.

The Docker image has not been built or deployed from this repo yet; do a first deploy with a throwaway admin password and check `/healthz`.

## Backups
- A consistent snapshot of the database is written to `DATA_DIR/backups` about once a day; the newest `BACKUP_KEEP` (default 7) are kept. Set `BACKUP_KEEP=0` to turn this off.
- Admins can click **Download backup now** on the Admin page at any time.
- Screenshots are plain files in `DATA_DIR/uploads` and are not inside the `.db` file. The backup folder lives on the same disk as the data, so it does not protect against losing the disk: also enable your host's disk snapshots or copy `DATA_DIR` off the machine.
- To restore: stop the app, replace `bugtracker.db` in `DATA_DIR` with a backup file renamed to that name, and start it again.

## Notifications (optional)
Set `WEBHOOK_URL` to a Slack or Discord incoming-webhook URL (treat it as a secret) and optionally `APP_URL` so messages link to the bug. The app posts when a bug is created, assigned, changes status, is commented on, or is bulk-updated. Nothing is sent when `WEBHOOK_URL` is unset. Email notifications are not included.

## Branding
`BRAND_NAME`, `BRAND_COLOR` (`#RRGGBB`) and `BRAND_LOGO` (an `https://` or `/path` image URL) change the name, accent colour and logo. Users can switch light/dark with the button in the header.

## Using it
- **Board:** eight columns (To Do, Blocked, Up Next, In Progress, In Review, Re Opened, Ready for QA, Done). Drag cards between them, or change status on the bug page or in bulk on the List page. Databases from the earlier 4-column version are upgraded automatically on start (Open becomes To Do, Resolved and Closed become Done). Filter by project, severity, assignee, label, text, or "Assigned to me".
- **List:** same filters as a table. Tick bugs to change status or assignee for many at once, or **Export CSV** (spreadsheet formulas are neutralised).
- **Dashboard:** active bugs by severity and assignee, bugs per project, created vs moved to Done over 14 days.
- **Bug page:** edit fields and labels, comment (edit or delete your own), and see the activity history. Paste a screenshot with Ctrl+V or drag images onto the page.

## Tests
`npm test` runs an API test suite against a throwaway database (auth, roles, bugs, bulk, CSV, comments, uploads, backups, webhooks, throttling). A GitHub Actions workflow is in `.github/workflows/ci.yml`.

## Passwords
- **Change your own:** click your name in the top right, then use the Account page. It needs your current password, and it signs out your other sessions.
- **Forgotten or temporary password:** an admin opens **Admin**, clicks **Reset password** next to the user and sets a new one, then shares it securely. That user is signed out everywhere.
- Failed logins are throttled (10 failures per 15 minutes per IP). Successful logins never count. Behind a proxy host (Render, Railway, nginx) set `TRUST_PROXY=1` so the real client IP is used.

## Roles
- **member:** create/edit bugs, comment, upload screenshots, change status/assignee.
- **admin:** everything above, plus create users and projects, change roles, deactivate or reactivate users, reset passwords, download backups, delete bugs, and edit or delete any comment.

Deactivating a user signs them out and blocks login but keeps their bugs and comments. Admins cannot change their own role or status.

## Limits and notes
- Single server instance (SQLite). Fine for a team; move to Postgres if you need several instances.
- Images only (PNG, JPEG, GIF, WebP), max 5 MB each. Files are served only to signed-in users.
- Not included: email notifications, self-service "forgot password" by email (admins reset passwords instead), Jira integration, sprints.
