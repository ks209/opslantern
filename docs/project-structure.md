# Project structure

[← Back to the README](../README.md)

```
├── server.js               # Express entry point: sessions, static, API, poller
├── services.json           # Your services (git-ignored; copy services.example.json)
├── alert-rules.json        # Alert rule definitions
├── Dockerfile              # Multi-stage image (native module built, runs as node)
├── docker-compose.yml      # Volumes, healthcheck, TZ, host port 3010
├── .env.example            # All environment variables, documented
├── src/
│   ├── config.js           # Config/env/services/rules loading + validation
│   ├── configStore.js      # Writes services.json / probes.json for the Endpoints page
│   ├── configEdit.js       # Validation and connection checklist for that page - pure
│   ├── reload.js           # Applies a config change to every running module
│   ├── logger.js           # Timestamped leveled logging
│   ├── actuator.js         # Actuator HTTP client (timeouts, retries, backoff)
│   ├── poller.js           # 30s polling loop, snapshots, history buffers, rates
│   ├── alertEngine.js      # Rule evaluation -> open/resolve alerts
│   ├── db.js               # SQLite (better-sqlite3): alerts, rules, metric history
│   ├── janitor.js          # Hourly retention pruning + DB size cap enforcement
│   ├── digest.js           # Daily ops digest -> Google Chat
│   ├── sslMonitor.js       # TLS certificate expiry/trust checks per host
│   ├── probes.js           # Synthetic endpoint checks with phase timings
│   ├── domainMonitor.js    # Domain registration expiry over RDAP
│   ├── healthComponents.js # Per-dependency health from /actuator/health
│   ├── expiry.js           # Certificates + domains in one urgency list
│   ├── notifier.js         # Sends alerts to Google Chat
│   ├── webhook.js          # Webhook validation, masking, error texts - pure
│   ├── mutes.js            # Notification mute windows (Chat stays quiet), scheduled windows
│   ├── scope.js            # Mute scope grammar (*, service, group:x, id) - pure
│   ├── hostnames.js        # slugify, registrable domain, default group - pure
│   ├── deployDetect.js     # Restart/deploy detection from uptime + build - pure
│   ├── sloMath.js          # Availability / error budget arithmetic - pure
│   ├── slo.js              # SLO report per service and group (cached 60s)
│   ├── loggerGuard.js      # Temporary logger levels with auto-revert
│   ├── chat/verify.js      # Google-signed JWT verification for /chat
│   ├── chat/commands.js    # Slash command engine (transport-free)
│   ├── chat/parse.js       # Command / duration / "at HH:MM" parsing - pure
│   ├── chat/router.js      # POST /chat endpoint
│   ├── auth.js             # bcrypt login, session guard, rate limiting
│   ├── routes/api.js       # All /api endpoints
│   ├── routes/config.js    # /api/config: the Endpoints page
│   └── routes/notifications.js # /api/notifications: the Google Chat webhook
├── public/                 # Static frontend (plain HTML/CSS/JS)
│   ├── *.html              # login, overview, service, traffic, schedulers,
│   │                       # loggers, deployments, alerts, slo, endpoints, tv (wall mode)
│   ├── css/style.css       # Theme tokens (light/dark) + components
│   └── js/                 # common.js (shell, charts, fetch) + one file per page
├── test/                   # node:test unit tests for the pure modules (npm test)
├── docs/                   # Configuration, deployment, Chat, API
├── scripts/
│   ├── setup.js            # npm run setup: choose a password, write .env
│   ├── build-portable.js   # npm run build:portable: single-file builds
│   ├── portable.js         # Entry point inside those files
│   ├── hash-password.js    # Generate ADMIN_PASSWORD_HASH
│   ├── mock-service.js     # One fake actuator service for testing
│   ├── demo.js             # npm run demo: launcher, fully isolated from .env and data/
│   └── demo/               # Demo fleet, incident script, history seeder
└── data/                   # SQLite database (created at runtime, git-ignored)
```
