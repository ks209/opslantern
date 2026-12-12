# Features, page by page

[← Back to the README](../README.md)

| Page | What it shows |
|---|---|
| **Overview** | One card per service: status (UP / DEGRADED / DOWN), version, last poll, uptime, CPU, memory, disk, DB pool, threads, request rate, error rate. Services are **grouped** (collapsible, with per-group health / req/s / error rate), with search, status filters, and "problems first" sorting — built for 30+ services. Overall charts mark restarts and deploys. |
| **Service Detail** | Health components, JVM heap/non-heap, GC stats (incl. overhead & live data), **HikariCP pool** (active/idle/pending/timeouts/acquire time), system (disk, load average, open files, tomcat sessions, log-error rate), HTTP metrics, top endpoints, active profiles, build info — plus CPU / memory / heap-trend / thread / DB-pool / RPS charts and an on-demand **thread dump viewer** (grouped by state, BLOCKED first, searchable by thread name or stack frame). |
| **Live Traffic** | Current & peak RPS, avg / P95 / P99 response time, totals, error % — charts default to the **top 10 services by RPS** with a searchable service picker; click a line to open that service. |
| **SLOs** | Availability and **error budget** per service and per group over 24h / 7d / 30d against `SLO_TARGET` (default 99.9%), from recorded status changes, plus request success rate. Worst first. |
| **API Leaderboard** | Busiest HTTP endpoints across all services: total requests, req/min, avg and max latency per endpoint (aggregated from every service's `http.server.requests` URI tags, cached 60s). |
| **Schedulers** | Spring `@Scheduled` tasks from `/actuator/scheduledtasks`: schedule, last run, next run, status. |
| **Loggers** | Browse/search all loggers, change levels (OFF…TRACE) at runtime via `/actuator/loggers`. |
| **Deployments** | Version, git commit, build time, environment, active profiles from `/actuator/info`, plus a history of **detected restarts and deploys** (a JVM start with a new build = deploy). The same events are drawn as dashed lines on charts and named in alerts that open soon after. |
| **Endpoints** | Add, edit, test and remove monitored services and probes, with no restart. **Test** tries the URL first and says which Actuator endpoints are missing and how to expose them. Changes are written to `services.json` / `probes.json` and recorded in the audit log. |
| **Alerts** | Rule-based alerts covering status, heap, CPU, **disk**, error rate, threads, **DB pool (pending/usage)**, GC overhead, log-error spikes, slow responses, and restart detection. Rules are **editable from the UI** (no restart), active / resolved / full history persisted in **SQLite**, and open/resolve events can be **pushed to Google Chat**; the webhook is added and tested on the same page. |
| **TV Mode** | Full-screen wall-display view: big status tiles for every service (problems first), summary chips, live clock, and a scrolling **active-alert ticker**. Forced dark theme, fullscreen button, auto-refresh. |

Services get **stable, visually distinct colors** across all charts: the first
8 come from a hand-validated palette; beyond that a golden-angle generator
produces deterministic, well-separated hues for arbitrarily large fleets.

Backend polls every service **every 30 s**; the UI auto-refreshes **every 15 s**.
Session-based login (bcrypt-hashed password), all APIs protected, light & dark themes.

**Metric history is persisted to SQLite**: charts have a range picker
(Live / 1h / 3h / 6h / 12h / 24h / 3d / 7d) on the Service Detail and Live
Traffic pages, long ranges are downsampled server-side (~400 points), and
history survives dashboard restarts. A **janitor** prunes the database on boot
and hourly: metrics older than `METRICS_RETENTION_DAYS`, resolved alerts older
than `ALERT_RETENTION_DAYS`, and — if the file still exceeds `DB_MAX_SIZE_MB`
— the oldest metric points until it fits (incremental auto-vacuum returns the
space to the OS; rules and active alerts are never touched).
