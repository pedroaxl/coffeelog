# Deploying CoffeeLog

CoffeeLog is a single Node process serving a built SPA and a JSON API, backed by
one SQLite file. That makes it easy to run either as a native service or as a
Docker container. Below are the paths for a home server (e.g. Proxmox) plus how
to run it locally for testing.

> **Ports:** in **production there is only one port** (`8080`). The same process
> serves the web app *and* the `/api`. The two-port split (web on `5173`, API on
> `8080`) exists **only in development** with `npm run dev` — you do not expose
> `5173` on your server. Production serving depends on `npm run build` having
> produced `web/dist` first (the server logs which web directory it serves, or a
> warning if none is found).

---

## Run locally (testing & debugging)

```bash
npm install
npm run dev
```

Starts the Vite dev server on **:5173** (hot reload) and the Express API on
**:8080**. Open <http://localhost:5173> — the web app proxies `/api` and
`/uploads` to the backend.

Handy commands:

```bash
npm test          # server + web test suites (Vitest)
npm run typecheck # TypeScript across both workspaces
npm run build     # production bundle
```

- Dev data (SQLite DB + uploaded photos) lives in `./data` at the repo root.
  Wipe it with `rm -rf ./data`.
- **Gotcha:** `npm run dev:server` runs from the `server/` workspace, so a
  *relative* `DATA_DIR` set by hand resolves against `server/`, not the repo
  root. Leave it unset in dev, or pass an **absolute** path.

Smoke-test the real production artifact locally (one process, like production):

```bash
npm run build
DATA_DIR=$PWD/data PORT=8080 npm run start   # http://localhost:8080
```

---

## Proxmox — Option A: LXC + native Node (recommended, lightest)

No Docker layer; the app is just Node + a SQLite file. This setup follows the
home-lab deploy contract (`padrao-deploy-apps.md` v1): **one checkout, one
script, one health check.**

| What | Where | Owner / mode |
|---|---|---|
| Checkout | `/opt/coffeelog` | `root:root` — the app cannot rewrite its own code |
| Data (SQLite, `uploads/`, `backups/`) | `/opt/coffeelog/data` | `coffeelog:coffeelog`, 0750 |
| Environment (`PORT`, `DATA_DIR`) | `/etc/coffeelog.env` | `root:root`, 0600 |
| Unit | `/etc/systemd/system/coffeelog.service`, copied from [`deploy/coffeelog.service`](../deploy/coffeelog.service) | — |
| GitHub deploy key (read-only) | `/root/.ssh/` | root |

`git`, `npm` and the build run as **root**. The service runs as the
unprivileged **`coffeelog`** user, sandboxed by systemd (`ProtectSystem=strict`,
`ProtectHome`, `PrivateTmp`, `NoNewPrivileges`) with write access to `data/`
only. The app writes nothing else: photos go to `data/uploads`, label PNG/ZIPs
are rendered in memory, multer keeps uploads in memory and sharp writes
straight to `data/uploads`.

### Fresh install

1. **Create an LXC** in Proxmox: Debian 12 or Ubuntu, ~1 vCPU / 512 MB–1 GB RAM
   / 4 GB disk. Give it a static IP (or a DHCP reservation).
2. **Install Node 22, git, sqlite3 and a build toolchain** (for the native
   modules) inside the container. Node 22 is what CI uses; `better-sqlite3` 11
   does not build on Node 26.
   ```bash
   apt update && apt install -y git curl sqlite3 python3 make g++
   curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
   apt install -y nodejs
   ```
3. **Service user, checkout, data dir and env file:**
   ```bash
   useradd --system --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin coffeelog
   git clone <your-repo-url> /opt/coffeelog          # as root, with the deploy key
   install -d -o coffeelog -g coffeelog -m 0750 /opt/coffeelog/data
   install -m 0600 -o root -g root /dev/null /etc/coffeelog.env
   printf 'PORT=8080\nDATA_DIR=/opt/coffeelog/data\n' > /etc/coffeelog.env
   ```
4. **Install the unit, then deploy:**
   ```bash
   cp /opt/coffeelog/deploy/coffeelog.service /etc/systemd/system/coffeelog.service
   systemctl daemon-reload
   systemctl enable coffeelog
   /opt/coffeelog/deploy/update.sh        # builds, writes build-info.json, starts, checks health
   ```
5. Open **http://\<container-ip\>:8080**.

### Updating: `deploy/update.sh`

```bash
/opt/coffeelog/deploy/update.sh              # to the tip of origin/main
/opt/coffeelog/deploy/update.sh <sha>        # to a published commit (7–40 hex)
/opt/coffeelog/deploy/update.sh --force      # rebuild + restart even if nothing changed
/opt/coffeelog/deploy/update.sh --check      # health check only (status=noop on success)
```

Run as root. It refuses (exit **3**, nothing touched) unless the checkout is on
`main` with no modified tracked files, `git fetch` works, `sqlite3` is installed
and the target is on `origin/main` and ahead of `HEAD` — it only moves forward.
Then it:

1. snapshots the DB with `sqlite3 .backup` to
   `data/backups/coffeelog-<YYYYMMDD-HHMMSS>-<sha7>.db` (keeps the newest 5);
2. `git merge --ff-only`, `npm ci --ignore-scripts`, `npm rebuild better-sqlite3 sharp`
   (the only non-dev packages with install scripts), `npm run build`;
3. writes `build-info.json` (`{"commit","builtAt"}`, gitignored) and restarts;
4. waits up to 90 s for `GET /ops/health` to answer 200 **with the new commit**.

Exit codes: 0 ok / nothing to do, 1 failed after changing something (or health
failed), 2 usage / not root, 3 refused. The last line is always machine-readable:

```
DEPLOY_RESULT status=<ok|noop|failed|refused> from=<sha40> to=<sha40> backup=<path|->
```

It never rolls back. On failure it prints the journal, the previous commit, the
backup path and the manual steps; the normal way back is restoring the CT
snapshot the orchestrator takes before deploying.

### `GET /ops/health`

No auth, `Cache-Control: no-store`. **200** only if every check passes,
otherwise **503**:

```json
{
  "status": "ok", "app": "coffeelog",
  "commit": "<sha40|null>", "builtAt": "<ISO|null>",
  "startedAt": "<ISO>", "uptimeSec": 123,
  "checks": {
    "db":         { "ok": true, "latencyMs": 0.1 },
    "migrations": { "ok": true, "applied": 1, "total": 1 },
    "uploads":    { "ok": true }
  }
}
```

`commit`/`builtAt` come from `build-info.json`, read once at boot (`APP_COMMIT`
overrides the commit, for Docker/CI). `migrations` counts the one-shot
migrations recorded in `applied_migrations`; idempotent column adds re-run on
every boot and stop the server from starting if they fail. `/api/health` still
exists for compatibility.

### Migrating an existing install (CT 105)

For an install made with the old guide: checkout at `/opt/coffeelog` owned by
root, service **running as root** with `Environment=` lines, `PORT=8080`,
`DATA_DIR=/opt/coffeelog/data`, root's deploy key.

**0. Snapshot.** The host takes a snapshot of CT 105 first (home-lab session).
Everything below runs **inside CT 105 as root**.

**1. Pre-checks and note where you are**
```bash
cd /opt/coffeelog
git rev-parse HEAD | tee /root/coffeelog-pre-migration.sha
cp /etc/systemd/system/coffeelog.service /root/coffeelog.service.pre-migration
node -v                                  # expect v22.x
command -v sqlite3 || apt install -y sqlite3
git branch --show-current                # expect main
git status --porcelain --untracked-files=no
# The old script ran `npm install`, which may have rewritten package-lock.json.
# If that is the only modified file:  git checkout -- package-lock.json
```

**2. Service user and data ownership** (stop first, so nothing is written as root
in between; the rest of the checkout stays root)
```bash
systemctl stop coffeelog
useradd --system --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin coffeelog
chown -R coffeelog:coffeelog /opt/coffeelog/data
chmod 0750 /opt/coffeelog/data
find /opt/coffeelog -path /opt/coffeelog/data -prune -o ! -user root -print | head   # expect nothing
```

**3. Environment file**
```bash
install -m 0600 -o root -g root /dev/null /etc/coffeelog.env
printf 'PORT=8080\nDATA_DIR=/opt/coffeelog/data\n' > /etc/coffeelog.env
```

**4. Get the new script and unit, and confirm the expected commit arrived.**
`EXPECTED` is the short SHA of the published commit that adopts this contract
(take it from `git log origin/main` on your machine, after the push). Without
this check, a commit that was never pushed leaves the CT rebuilding the old
version with the old script, silently.
```bash
EXPECTED=<sha7 of the published commit>
git fetch origin main && git merge --ff-only origin/main
[ "$(git rev-parse --short=7 HEAD)" = "$EXPECTED" ] || echo "STOP: HEAD is not $EXPECTED"
cp deploy/coffeelog.service /etc/systemd/system/coffeelog.service
systemctl daemon-reload
```
If `git fetch` fails, investigate with **one** attempt, not a loop: a burst of
SSH connections to GitHub (4–5 in ~90 s) gets the source blocked by the UniFi IPS.

**5. First deploy with the new script.** `HEAD` is already the tip, but there is
no `build-info.json` yet, so it does a full `npm ci` + rebuild + build, writes
it, starts the service under the new unit and checks health. (It fetches once
more itself; that is the second and last GitHub connection of this runbook.)
```bash
[ "$(git rev-parse --short=7 HEAD)" = "$EXPECTED" ] && ./deploy/update.sh
```
Expect the last line `DEPLOY_RESULT status=ok …`.

**6. Verify**
```bash
curl -s http://127.0.0.1:8080/ops/health        # "status":"ok", every check "ok":true
git -C /opt/coffeelog rev-parse HEAD            # must equal "commit" above
ps -o user= -C node                             # coffeelog
systemctl show coffeelog -p User -p ProtectSystem   # User=coffeelog, ProtectSystem=strict
```
Then add a photo to a coffee in the app (exercises writing to `data/uploads`)
and print/export a label. Optional cleanup: the old script left
`data/coffeelog.db.backup-*` files; new backups live in `data/backups/`.

**7. Going back**
- Preferred: roll CT 105 back to the snapshot from step 0 (on the host).
- By hand, inside the CT:
  ```bash
  systemctl stop coffeelog
  cp /root/coffeelog.service.pre-migration /etc/systemd/system/coffeelog.service
  systemctl daemon-reload
  cd /opt/coffeelog && git reset --hard "$(cat /root/coffeelog-pre-migration.sha)"
  npm install && npm run build
  systemctl start coffeelog
  ```
  The old unit runs as root, which can still read and write the `coffeelog`-owned
  `data/`, so ownership does not need reverting. `/etc/coffeelog.env` and the
  `coffeelog` user are simply unused.

---

## Proxmox — Option B: LXC/VM + Docker

Uses the repo's [`Dockerfile`](../Dockerfile) and [`docker-compose.yml`](../docker-compose.yml).

1. For an **unprivileged LXC**, enable Docker support first: add
   `features: nesting=1,keyctl=1` to `/etc/pve/lxc/<id>.conf` and reboot the
   container. (A full VM needs nothing special.)
2. Install Docker, then:
   ```bash
   git clone <your-repo-url> /opt/coffeelog && cd /opt/coffeelog
   docker compose up -d --build
   ```
3. Open **http://\<host-ip\>:8080**. Data persists in the `coffeelog-data`
   Docker volume.

**Update later:** `git pull && docker compose up -d --build`.

---

## After it's up

- **Set the instance URL:** Settings → Instance URL (e.g. `192.168.0.50:8080`).
  QR labels encode this, so scanning a printed label with a phone camera opens
  that unit directly.
- **Backups:** everything is one directory — the SQLite DB + `uploads/`.
  - Option A: back up `/opt/coffeelog/data`.
  - Option B: back up the `coffeelog-data` Docker volume.
  - Or Settings → **Export backup (JSON)** for a portable dump.
  - A periodic Proxmox snapshot of the container also covers it.
- **Scanner note:** the in-app camera scanner needs a secure context. Over plain
  `http://<ip>` most browsers block camera access and the scanner falls back to
  manual code entry — but your **phone's native camera** opening the label URL
  works regardless. For the in-app camera on the LAN, front it with HTTPS (e.g. a
  Caddy reverse proxy) later.

---

## Troubleshooting

- **`Cannot GET /` at the root (API works, site doesn't):** the server didn't find
  the built web app. Make sure you ran `npm run build` (it produces `web/dist`),
  then restart. The startup logs print either `Serving web app from: …` or a
  warning that no build was found. There is only one port to open (`8080`) — you
  do **not** need to expose `5173` in production; that's dev-only.
- **QR opens the wrong address:** set **Settings → Instance URL** to how you reach
  the server on your LAN (e.g. `192.168.0.50:8080`). Labels printed afterwards
  encode that address; re-export any labels you generated before setting it.
