# Configuration

[← Back to the README](../README.md)

## Services — `services.json`

The easiest way is the **Endpoints** page: add, test, edit or remove services
and probes there, and changes apply without a restart. It writes the files
described here, keeps any extra fields you added by hand, and saves the previous
version as `services.json.bak` or `probes.json.bak`.

A service's id comes from its name, so renaming one starts a new history.
Probes linked to it are updated to match; mutes and Chat commands that use the
old id are not.

To edit the file yourself, copy the template and restart after each change:

```bash
cp services.example.json services.json
```

```json
[
  { "name": "Referral Service", "url": "http://localhost:8080", "environment": "production" },
  { "name": "Wallet Service",   "url": "http://localhost:8081", "environment": "production" }
]
```

`environment` is an optional label shown on the Deployments page.

`group` is optional. Without it a service is grouped by its host - the
subdomain label nearest the registered domain, so `mainapi.example.com` ->
`mainapi` and `mainapi.logistics.example.com` -> `logistics`. Set it to
group by team or product instead:

```json
{ "name": "partner-kyc", "url": "https://…/partner/kyc", "group": "Partners" }
```

Groups drive the Overview grouping, the SLO page, `/status <group>` in Chat,
and group mutes (`group:partners`).

## Secrets — `.env`

`npm run setup` asks for a password and writes a minimal `.env` for you. It
never overwrites an existing one. To do it by hand:

```bash
cp .env.example .env
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"   # -> SESSION_SECRET
npm run hash-password -- "yourStrongPassword"                              # -> ADMIN_PASSWORD_HASH
```

Edit `.env` and set at least `SESSION_SECRET` and `ADMIN_PASSWORD_HASH`.
Without them the dashboard still runs for evaluation, with default
credentials **admin / admin** and a loud warning in the log.

All settings (`PORT`, `POLL_INTERVAL_MS`, `ACTUATOR_TIMEOUT_MS`,
`ACTUATOR_RETRIES`, `HISTORY_POINTS`, `DB_FILE`, `METRICS_RETENTION_DAYS`,
`ALERT_RETENTION_DAYS`, `DB_MAX_SIZE_MB`, `DIGEST_TIME`, `LOG_LEVEL`,
`COOKIE_SECURE`, `TRUST_PROXY`) are documented in `.env.example`, plus
`SSL_CHECK_INTERVAL_HOURS` (default 6) and `SSL_CHECK_TIMEOUT_MS` (default 10000)
for certificate monitoring, and `PROBE_INTERVAL_MS` (default 60000),
`PROBE_TIMEOUT_MS` (default 10000) and `PROBE_FAILURES_TO_ALERT` (default 2)
for endpoint probes, plus `DOMAIN_CHECK_INTERVAL_HOURS` (default 24),
`DOMAIN_CHECK_TIMEOUT_MS` (default 10000), `RDAP_BASE_URL` and `DOMAINS` for
domain expiry, and `HEALTH_IGNORE_COMPONENTS` (default `ping`) for dependency
health, and `CHAT_PROJECT_NUMBER`, `CHAT_ADMIN_EMAILS`, `CHAT_ALLOWED_SPACES`,
`CHAT_LOG_REVERT_MINUTES` and `CHAT_MAX_MUTE_HOURS` for the Google Chat app,
plus `SLO_TARGET` (default 99.9, percent) for the SLO page and
`DEPLOY_CORRELATION_MINUTES` (default 30) for how recent a restart/deploy must
be to be named in a new alert.

## Alert rules

Rules live in **SQLite and are edited directly on the Alerts page** — add,
change thresholds, enable/disable, or delete, and changes apply on the next
poll with no restart. `alert-rules.json` is only the **seed**: on boot, any
rule id it contains that isn't in the database yet is inserted (your UI edits
are never overwritten).

The default pack covers: service DOWN, heap > 90%, CPU > 90%, disk > 90%,
error rate > 10%, threads > 500, DB pool pending > 2, DB pool usage > 90%,
GC overhead > 10%, log errors > 30/min, avg response > 1s, and service
restarted (uptime < 5 min, self-resolves).

Metrics: `status`, `heapPercent`, `cpuPercent`, `systemCpuPercent`, `diskPercent`,
`errorRate`, `threadCount`, `rps`, `avgMs`, `hikariActive`, `hikariPending`,
`hikariUsagePercent`, `gcOverheadPercent`, `loadAvg1m`, `logErrorsPerMin`,
`tomcatSessions`, `nonHeapUsed`, `uptimeSec`. Operators: `>` `>=` `<` `<=` `==` `!=`.
Severities: `critical`, `serious`, `warning`.

## Google Chat notifications (optional)

Create an incoming webhook in your Chat space (**Apps & integrations →
Webhooks**), then paste it on the **Alerts** page under **Notifications**. You
can send a test message first and choose which severities are sent. Changes
apply without a restart.

The link is a credential, so it is never shown again after saving, and the
audit log only records the first characters of the space id. It is stored in
the SQLite database: protect `data/` and its backups as you would `.env`.

Setting it in `.env` also works. The Alerts page wins when both are set, and
**Remove** there goes back to `.env`:

```bash
GCHAT_WEBHOOK_URL=https://chat.googleapis.com/v1/spaces/XXXX/messages?key=...&token=...
NOTIFY_SEVERITIES=critical,serious,warning
```

Every alert open (`🔴 [CRITICAL] wallet is DOWN …`) and resolve
(`✅ RESOLVED wallet: Service DOWN (lasted 12m)`) is pushed. Webhook failures
are logged and never affect polling.

## Daily digest (optional)

With the webhook configured, set `DIGEST_TIME=09:00` (server-local `HH:MM`)
to receive one summary message per day: overall status, currently down/degraded
services, alert counts for the last 24 h (with the noisiest services), and
current/peak traffic. The **"Send digest to Chat"** button on the Alerts page
posts it immediately — useful for checking the format.

## SSL certificate monitoring

Every `SSL_CHECK_INTERVAL_HOURS` (default 6h, plus once shortly after boot) the
dashboard does one TLS handshake per unique https host:port in `services.json`
and records days until expiry, issuer, covered names, TLS version, and whether
the chain is trusted and matches the hostname. Results are shown on the
**SSL Certificates** page (with a **Check now** button) and in the daily digest.

Alerts use normal, UI-editable rules on the `sslDaysLeft` / `sslTrusted`
metrics, evaluated per host (one alert per host, naming the services behind it).
Seeded defaults: < 21d warning, < 14d serious, < 7d critical, not trusted
critical. 21d rather than 30d because Let's Encrypt renews at 30 days left, so
only an overdue renewal alerts. A host that can't be reached leaves SSL alerts
untouched; that is the Service DOWN rule's job.

## Endpoint probes (optional)

The poller asks each service's own actuator whether it is healthy. A probe asks
the question a client would: it calls a real URL through DNS, the load balancer
and TLS, checks the HTTP status (and optionally the response body), and times
each phase separately — DNS, TCP, TLS, server wait (time to first byte) and
download. That is how a 502 from the ingress, a slow handshake or a DNS problem
shows up while `/actuator/health` still says UP.

Add probes on the **Endpoints** page, or copy `probes.example.json` to
`probes.json` (or point `PROBES_FILE` elsewhere)
and list what to call:

```json
[
  {
    "name": "KYC health via LB",
    "url": "https://pay.example.com/kyc/actuator/health",
    "method": "GET",
    "expectStatus": [200],
    "expectBody": "\"status\":\"UP\"",
    "service": "kyc",
    "timeoutMs": 15000
  }
]
```

Only `name` and `url` are required. `method` may be GET or HEAD only — a monitor
must never POST to production. `expectStatus` defaults to `[200]`; list every
acceptable code (several service roots answer 404, so probe a real path or widen
the list). `service` links the probe to a service id for the UI. An invalid entry
is skipped with a warning instead of failing boot.

Results appear on the **Endpoint Probes** page (per-phase timings, a strip of
recent results, **Run now**) and in the daily digest. Alerting uses the
`probeOk` / `probeMs` / `probeTtfbMs` rules: seeded defaults are "probe failing"
(critical) and "probe > 3s" (warning). A probe must fail
`PROBE_FAILURES_TO_ALERT` times in a row (default 2) before it alerts, so one
dropped request stays quiet.

## Domain registration expiry

A certificate check cannot see this one: if the domain registration lapses,
every host under it stops resolving at once. The registrable domain of each
monitored service is derived from `services.json`
("pay.example.com" → `example.com`) and looked up once a day
(`DOMAIN_CHECK_INTERVAL_HOURS`) over RDAP — the JSON successor to WHOIS — via
`RDAP_BASE_URL` (default `https://rdap.org/domain`, a redirector to whichever
registry is authoritative for the TLD). Set `DOMAINS` (comma-separated) to
check a different list, e.g. a domain that has no service yet.

The **SSL & Domains** page shows days left, expiry date, registrar, registry
status (such as `client transfer prohibited`), nameservers, and how many hosts
and services depend on the name. Alerting uses the `domainDaysLeft` rules:
seeded defaults are < 60d warning, < 30d serious and < 14d critical, since
registrar auto-renewal usually happens around 30 days out. A failed lookup
leaves the metric unknown and never opens or resolves an alert; the failure is
shown on the page and logged.

## Dependency health

`/actuator/health` does not only carry an overall status — it lists what the
service depends on: `db`, `redis`, `kafka`, `mail`, `diskSpace` and any custom
indicator. The poller already fetches that document every cycle, so every
component is flattened (nested groups such as two datasources become
`datasources.primary` / `datasources.replica`) and tracked per service.

Alerting is the `componentUp` rule — seeded as "Dependency DOWN" (serious) —
and the message names the cause: `Dependency "redis" on kyc is DOWN
(RedisConnectionFailureException: Connection refused)`. `UP` maps to 1, `DOWN`
and `OUT_OF_SERVICE` to 0, and `UNKNOWN` to "don't know", which never opens or
resolves an alert. Set `HEALTH_IGNORE_COMPONENTS` to skip noisy indicators
(`ping` is skipped by default).

The **Dependencies** page lists what is down right now, a full filterable
table, and — most usefully — cards grouped *by dependency type*, so when one
database or Redis dies you see every affected service in one place instead of
one alert per service. A service that is DOWN reports no components, because
its dependencies are then genuinely unknown; the Service DOWN alert covers it.

Note that Spring marks the overall status DOWN when any component is DOWN, so a
dead dependency usually opens a Service DOWN alert *and* a Dependency DOWN
alert. That is deliberate: the first says something broke, the second says
what.

## One list of everything that expires

Certificates and domains are checked by different modules on different
schedules, but the operational question is the same: what runs out next, and
what breaks when it does? The **Expiring Soonest** table at the top of the
**SSL & Domains** page merges both into one urgency-sorted list (expired,
critical, unknown, due soon, fine) with the impact of each — how many services
or hosts depend on it. Certificates use 7/21-day thresholds and domains 30/60,
matching their renewal cycles.

Adding a future time-based check means adding one collector in `src/expiry.js`;
the API and the page need no changes.
