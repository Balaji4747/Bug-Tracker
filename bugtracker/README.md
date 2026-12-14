# Bug Tracker

A small Jira-style bug tracker: projects, bugs with severity/priority/status, assignees, labels, comments, screenshots, a Kanban board, a bulk-edit list with CSV export, a dashboard, activity history, optional Slack/Discord notifications, daily backups, and light/dark themes.

Stack: Node 20, Express, SQLite (`better-sqlite3`), plain HTML/JS frontend (SortableJS for drag and drop).

## How it works

Think of a restaurant: the browser is the dining room, the server is the kitchen, and the database is the storage room.

- **Frontend (FE):** what you see and click in the browser. Files in `public/` (`index.html`, `app.js`, `style.css`). It stores nothing; it shows data and sends your actions to the backend.
- **Backend (BE):** the program in `server.js` (Node + Express). It checks who you are, applies the rules, and reads or writes the database. The browser talks to it through the API (messages like `GET /api/bugs` or `PATCH /api/bugs/5`).
- **Database:** `data/bugtracker.db` (SQLite) keeps users, projects, bugs, comments and history. Screenshots are image files in `data/uploads/`, daily copies of the database are in `data/backups/`.

```
 BROWSER (Frontend)              SERVER (Backend)               STORAGE
+------------------+            +--------------------+         +---------------------+
|  public/         |  1 request |  server.js         | 3 read  |  data/              |
|                  | ---------> |  (Node + Express)  | ------> |   bugtracker.db     |
|  Login, Board,   |            |                    |  /write |    users, projects, |
|  List, Dashboard,| <--------- |  - checks login    | <------ |    bugs, comments,  |
|  Bug page        |  2 answer  |  - applies rules   |  4 data |    activity         |
|                  |            |  - saves + history |         |   uploads/ (images) |
+------------------+            +---------+----------+         |   backups/ (daily)  |
                                          |                    +---------------------+
                                          | 5 notify (optional)
                                          v
                                 +--------------------+
                                 |  Slack / Discord   |
                                 |  (WEBHOOK_URL set) |
                                 +--------------------+
```

**What happens when you drag a card to Done**

```
 You drag the card
      |
      v
 [Browser]  PATCH /api/bugs/5  { status: "done" }  + your login cookie
      |
      v
 [Server]   1. Is the cookie valid?        no -> 401 not signed in
            2. Is "done" a real status?    no -> 400 bad request
            3. Save to the database
            4. Add a line to the activity history
            5. Post to Slack (only if WEBHOOK_URL is set)
      |
      v
 [Browser]  reloads the board, the card is in the Done column
```

**How login works**

```
 Email + password --> Server compares with the stored hash (never plain text)
                         |
              match      |      no match
                |        |         |
                v                  v
   Server creates a random     "Invalid email or password"
   ticket (cookie, 7 days)     (10 failures in 15 min blocks that IP)
                |
                v
   Browser sends the cookie with every later request,
   so you stay signed in
```

**Where each part lives**

| Part | Files | Job |
|---|---|---|
| Frontend | `public/index.html`, `app.js`, `style.css` | What you see and click |
| Backend | `server.js` | Rules, login and the API |
| Database | `db.js`, `data/bugtracker.db` | The tables and the saved data (also upgrades older databases on start) |
| Uploads and backups | `data/uploads/`, `data/backups/` | Screenshots and daily copies |
| Tests | `test/api.test.js` | Checks the backend still works after changes |
| Deploy | `Dockerfile`, `docker-compose.yml`, `Caddyfile`, `render.yaml` | Packaging it to run on a host (AWS or Render) |

Words you will hear: **API** is the set of messages the browser can send the server. A **cookie** is a small ticket in the browser that proves you are signed in. A **hash** is a one-way scramble of a password. A **webhook** is a private web address the server posts messages to. **Deploy** means putting the app on a hosting computer so the whole team can open one web address.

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

## Deploy on AWS (EC2) with HTTPS

Uses `docker-compose.yml` (the app plus Caddy, which gets and renews the HTTPS certificate automatically) and `Caddyfile`.

1. **Launch an EC2 instance** (Ubuntu 22.04 or 24.04, t3.small is plenty) with an EBS volume of at least 10 GB.
2. **Security group inbound rules:** 443 from anywhere, 80 from anywhere (certificate issuing and HTTPS redirect), 22 from your IP only. Do **not** open 3000.
3. **Point a domain at it:** create a DNS `A` record (for example `bugs.yourcompany.com`) pointing to the instance's public IP. Use an Elastic IP so the address does not change on restart. Wait until the name resolves before starting the app.
4. **Install Docker** on the instance:
   ```
   curl -fsSL https://get.docker.com | sudo sh
   sudo usermod -aG docker $USER      # then log out and back in
   ```
5. **Get the code and configure it:**
   ```
   git clone https://github.com/Balaji4747/Bug-Tracker.git
   cd Bug-Tracker/bugtracker
   cp .env.example .env
   nano .env        # set DOMAIN, ADMIN_EMAIL, ADMIN_PASSWORD (and optionally WEBHOOK_URL, APP_URL, BRAND_*)
   chmod 600 .env
   ```
   Never commit `.env`. `COOKIE_SECURE=true` and `TRUST_PROXY=1` are already set by the compose file.
6. **Start it:**
   ```
   docker compose up -d --build
   docker compose logs -f
   ```
   Open `https://<your domain>/healthz`. It should return `{"ok":true}`. Then sign in as the admin and change the password on the Account page.
7. **Update later:**
   ```
   git pull
   docker compose up -d --build
   ```
   Data lives in the `bugtracker-data` Docker volume and survives rebuilds and restarts.

After the first start you can delete `ADMIN_PASSWORD` from `.env`; it is only used while the database is empty.

**Back up the data:** enable regular EBS snapshots (AWS Backup or Data Lifecycle Manager) for the instance's volume. That covers the database, the daily `backups/` copies and the screenshots in one go. The app also keeps its own daily database snapshots, but they sit on the same disk.

**Troubleshooting:** if the site shows a certificate error, check that the DNS record resolves to this instance and that ports 80 and 443 are open, then run `docker compose logs caddy`. If login works on the page but you are signed out immediately, `COOKIE_SECURE=true` is being used over plain HTTP: use the HTTPS address.

This setup has not been run on a real instance yet. Do a first pass with a throwaway admin password.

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
