# API reference

[← Back to the README](../README.md)

| Method | Path | Description |
|---|---|---|
| POST | `/api/login` | `{ username, password }` → session cookie |
| POST | `/api/logout` | End session |
| GET | `/api/session` | Session status |
| GET | `/api/services` | Snapshot of every service |
| GET | `/api/services/:id` | Deep detail (health, JVM, GC, endpoints, history); `?range=1h…7d` serves persisted history |
| GET | `/api/metrics` | Per-service metric history for charts; `?range=1h\|3h\|6h\|12h\|24h\|3d\|7d` serves downsampled SQLite history |
| GET | `/api/traffic` | Overall traffic summary + aggregate history |
| GET | `/api/threaddump/:service` | Live JVM thread dump (on demand) |
| POST | `/api/digest/send` | Post the daily ops digest to Google Chat now |
| GET | `/api/ssl` | Cached certificate check per unique https host |
| POST | `/api/ssl/check` | Re-check every host's certificate now |
| GET | `/api/probes` | Latest endpoint probe results + recent history |
| POST | `/api/probes/run` | Run every endpoint probe now |
| GET | `/api/domains` | Cached domain registration expiry per domain |
| POST | `/api/domains/check` | Re-run the RDAP lookups now |
| GET | `/api/dependencies` | Health components per service, grouped by type |
| GET | `/api/expiring` | Certificates + domains, most urgent first |
| POST | `/api/alerts/:id/ack` | Acknowledge an active alert |
| GET | `/api/mutes` | Open and scheduled mute windows (with what each covers) + logger changes awaiting revert |
| GET | `/api/mutes/preview?scope=` | Services and active alerts a scope would cover |
| POST | `/api/mutes` | Open a mute window `{ scope, minutes, reason, startsAt? }`; `startsAt` (ISO, at most 14 days ahead) schedules it |
| GET | `/api/groups` | Service groups `{ id, name, serviceIds }` |
| GET | `/api/events` | Detected restarts/deploys; `?range=24h\|3d\|7d\|30d\|90d`, `&service=id` |
| GET | `/api/slo` | Availability + error budget per service and group; `?window=24h\|7d\|30d` |
| DELETE | `/api/mutes/:id` | End a mute window early |
| GET | `/api/config` | Services and probes as configured, and whether each file is writable |
| POST | `/api/config/services/test` | Try `{ url }` and return a checklist of what it exposes; saves nothing |
| POST | `/api/config/probes/test` | Run a probe once; saves nothing |
| POST | `/api/config/services` | Add a service `{ name, url, group?, environment? }` |
| PUT | `/api/config/services/:id` | Update a service; returns its id, which follows the name |
| DELETE | `/api/config/services/:id` | Stop monitoring a service (resolves its active alerts) |
| POST | `/api/config/probes` | Add a probe `{ name, url, method?, expectStatus?, expectBody?, service? }` |
| PUT / DELETE | `/api/config/probes/:id` | Update / remove a probe |
| GET | `/api/notifications` | Whether Google Chat is set up and for which severities; never the webhook itself |
| PUT | `/api/notifications` | `{ url?, severities }`; without `url` the current webhook is kept |
| POST | `/api/notifications/test` | Send a test message to `{ url }` or the current webhook |
| DELETE | `/api/notifications` | Forget the saved settings and fall back to `.env` |
| GET | `/api/audit` | Who changed what, from the web UI or Chat |
| POST | `/chat` | Google Chat app endpoint (JWT-verified, not session-based) |
| GET | `/api/alerts` | Active / resolved / history + configured rules |
| GET | `/api/alert-rules` | All alert rules (incl. disabled) |
| POST | `/api/alert-rules` | Create a rule |
| PUT | `/api/alert-rules/:id` | Update a rule (incl. enable/disable) |
| DELETE | `/api/alert-rules/:id` | Delete a rule (resolves its active alerts) |
| GET | `/api/loggers/:service` | All loggers of a service |
| POST | `/api/loggers/:service` | `{ logger, level }` — change level (null clears) |
| GET | `/api/deployments` | Version/git/build info per service |
| GET | `/api/schedulers` | Scheduled tasks per service |
| GET | `/api/leaderboard` | Busiest endpoints across all services (cached 60s) |
| GET | `/healthz` | Dashboard's own liveness probe (unauthenticated) |
