# Deployment

[← Back to the README](../README.md)

## Single-file builds

One file per platform that runs with nothing installed: Node.js and the app are
packed inside. Download them from the
[latest release](https://github.com/ks209/opslantern/releases/latest), or build
them yourself into `dist/` with `npm run build:portable`.

| Target | File |
|---|---|
| `win-x64` | `OpsLantern-windows.cmd` |
| `mac-arm64` | `OpsLantern-mac-apple-silicon.command` |
| `mac-x64` | `OpsLantern-mac-intel.command` |
| `linux-x64` | `OpsLantern-linux-x64.sh` |
| `linux-arm64` | `OpsLantern-linux-arm64.sh` |

Any platform can build all of them, and `npm run build:portable -- win-x64`
builds just one. The build needs internet access: it downloads Node.js (checked
against its published SHA-256) and the matching `better-sqlite3` binary, and
keeps both in `dist/.cache`.

Put the file in a folder of its own and run it:

- **The first time**, it asks whether you want the demo or your own services.
  Choosing your own asks for a password and writes `.env`; you then add
  services on the Endpoints page.
- **After that**, it starts straight away. `.env`, `services.json`,
  `probes.json` and `data/` all live next to the file.

```bash
./OpsLantern-linux-x64.sh demo                          # always the demo
./OpsLantern-linux-x64.sh setup                         # choose a password, write .env
./OpsLantern-linux-x64.sh hash-password "a password"    # for ADMIN_PASSWORD_HASH
./OpsLantern-linux-x64.sh check                         # test the file without starting anything
```

On macOS and Linux, run `chmod +x` on a downloaded file first, or start it with
`sh`. The files are not signed, so Windows and macOS may warn about an unknown
publisher. Each release has a `SHA256SUMS.txt` to check downloads against.

Pushing a tag such as `v1.0.0` builds and publishes a release
(`.github/workflows/release.yml`).

The build copies a fixed list of files, so your own `.env`, `services.json`,
`probes.json` and database are never included. To uninstall, delete the file
and the folder it unpacked to: `%LOCALAPPDATA%\OpsLantern` on Windows,
`~/Library/Caches/OpsLantern` on macOS, `~/.cache/opslantern` on Linux.

## Running with Docker

```bash
docker compose up -d --build     # build and start
docker compose logs -f           # follow the logs
docker compose restart           # pick up config / code changes
docker compose down              # stop
```

The dashboard is then on <http://localhost:3010> (host port 3010 → container
port 3000; change it under `ports` in `docker-compose.yml`).

What the compose file sets up:

- **`.env` is required** — compose reads it with `env_file`. Copy
  `.env.example` and fill it in before the first start.
- **`services.json` is required too**, at build time as well: copy
  `services.example.json` and list your services.
- **`./data` is a volume**, so alert history, metric history, mute windows and
  the audit trail survive `docker compose down`. Deleting that directory
  wipes the history.
- **`services.json` and `alert-rules.json` are mounted read-only.** Editing
  either is a `docker compose restart`, not a rebuild, and the container
  cannot write back to the live service list. The **Endpoints** page is
  therefore view-only here. They are also baked into the image, so it runs
  standalone without the mounts.
- **`probes.json` is commented out** in the volumes list. Uncomment it once
  the file exists — Docker creates a *directory* if you mount a file that is
  not there.
- **`TZ` defaults to `Asia/Kolkata`**, because `DIGEST_TIME` is server-local
  time and containers otherwise run on UTC (05:00 UTC would be 10:30 IST).
- **A healthcheck** polls `/healthz`, so `docker ps` shows whether the app is
  actually serving, and `restart: unless-stopped` brings it back after a
  reboot.
- **Logs are capped** at 5 × 10 MB via the json-file driver.

The image is multi-stage: `better-sqlite3` is a native module, so the build
stage carries python3/make/g++ and only `node_modules` plus the application
are copied into the runtime stage, which runs as the non-root `node` user.
`.dockerignore` keeps `node_modules`, `data/` and `.env` out of the build
context — a host-built `better-sqlite3` would not load inside the container.

Generating a password hash without a local Node install:

```bash
docker compose run --rm dashboard node scripts/hash-password.js "yourPassword"
```

On Linux, if the container cannot write to `./data`, give the volume to uid
1000 (`sudo chown -R 1000:1000 data`) — the container runs as `node`.

If you enable Google Chat commands, expose only `/chat` through your reverse
proxy to the published port; everything else stays on the VPN.

## Production deployment (PM2)

```bash
sudo npm install -g pm2

cd /opt/ops-dashboard
npm ci --omit=dev

pm2 start server.js --name ops-dashboard
pm2 save                       # persist the process list
pm2 startup systemd            # follow the printed instructions once

# Useful:
pm2 logs ops-dashboard
pm2 restart ops-dashboard
pm2 monit
```

The SQLite database (alert history + metric history) lives in
`./data/dashboard.db` (created automatically). Back it up like any file; it
survives restarts. Its size is self-managing: the janitor keeps it under
`DB_MAX_SIZE_MB` (default 500 MB) by pruning the oldest metric points.

## Nginx reverse proxy

```nginx
# /etc/nginx/sites-available/ops-dashboard
server {
    listen 80;
    server_name ops.example.internal;

    # Recommended: redirect to HTTPS (certbot --nginx sets this up)
    # return 301 https://$host$request_uri;

    location / {
        proxy_pass         http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header   Host              $host;
        proxy_set_header   X-Real-IP         $remote_addr;
        proxy_set_header   X-Forwarded-For   $proxy_add_x_forwarded_for;
        proxy_set_header   X-Forwarded-Proto $scheme;
        proxy_read_timeout 60s;
    }
}
```

```bash
sudo ln -s /etc/nginx/sites-available/ops-dashboard /etc/nginx/sites-enabled/
sudo nginx -t && sudo systemctl reload nginx
```

When behind nginx **with HTTPS**, set in `.env`:

```bash
TRUST_PROXY=1
COOKIE_SECURE=1
```

## Security notes

- Login is session-based (`express-session`, httpOnly + SameSite=Lax cookie,
  8 h lifetime); the password is verified against a **bcrypt** hash; login is
  rate-limited per IP.
- Every `/api/*` endpoint (except login/session) requires a session; HTML
  pages redirect to the login screen when unauthenticated.
- Sessions are stored in memory: a restart logs everyone out, and it is sized
  for a small ops team on one instance (this is an internal tool, not a
  multi-node public app).
- This dashboard can change logger levels on your services — keep it inside
  your private network, behind VPN, or add nginx allow/deny rules.
