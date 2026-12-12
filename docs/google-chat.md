# Google Chat commands

[← Back to the README](../README.md)

The webhook pushes alerts *out*; this lets people answer back from the space
where the alert landed, without a laptop or the VPN.

Read commands work for anyone in an allowed space:

| Command | What it does |
|---|---|
| `/status [service\|group]` | summary of all services, one group, or one service in detail (incl. its dependencies). A service wins over a group with the same name; `group:<name>` forces the group |
| `/slo [24h\|7d\|30d]` | availability and error budget, services below target first |
| `/alerts` | active alerts with their ids, mute and ack state |
| `/deps` | dependencies that are down, grouped by type |
| `/probes` | endpoint probe results |
| `/expiring` | certificates and domains by urgency |
| `/mutes` | open mute windows and logger changes awaiting revert |
| `/help` | the list, marking whether you are an admin |

Write commands additionally require the sender's email on
`CHAT_ADMIN_EMAILS`, and every one writes an audit row:

| Command | What it does |
|---|---|
| `/ack <id> [note]` | acknowledge an alert (shows on the Alerts page) |
| `/mute <service\|group:name\|*> <30m\|2h\|1d> [at HH:MM] [reason]` | pause Chat notifications, capped by `CHAT_MAX_MUTE_HOURS`. With `at HH:MM` (server-local, next occurrence) it is a scheduled maintenance window. The reply says which services and active alerts it covers |
| `/unmute <service\|group:name\|*>` | end the mute (or cancel a scheduled one) |
| `/log <service> <logger> <LEVEL>` | set a level on a live service, auto-reverted after `CHAT_LOG_REVERT_MINUTES` |
| `/digest` | post the daily digest now |

A **mute never hides anything**: alerts still open, resolve and appear on the
Alerts page (flagged 🔇) - only the Chat message is suppressed. Muting a
service also covers its dependency alerts, because `health:kyc:redis` carries
`kyc` as a path segment; probes have their own ids, so mute those by id.
`group:<name>` covers every service in the group, their dependency alerts and
the probes linked to them (`"service"` in probes.json). Groups always need the
`group:` prefix, so a group never shadows a service with the same name. The
Alerts page shows what a scope covers before the mute is created and `/mute`
says it in its reply; an unknown service or group is refused. Mutes can be
**scheduled** ahead (up to 14 days from the web UI) for planned maintenance;
they silence nothing until they start.

A **logger change always reverts**. The level the logger had before is
recorded, the change is applied, and a timer puts it back - so a forgotten
DEBUG cannot fill a disk. Re-running `/log` on the same logger keeps the
original revert target. The timers are in memory: a dashboard restart drops
pending reverts, which is logged loudly at the time and shown on the Alerts
page.

## Setting it up

1. In Google Cloud, enable the **Google Chat API** and configure the Chat app:
   app name, avatar, description; enable **interactive features** and
   **slash commands** if you want them listed in the UI (plain text works too).
2. Set the connection to **App URL** and point it at `https://<host>/chat`.
3. Put the project number in `.env` as `CHAT_PROJECT_NUMBER` — this is the
   audience every Chat-signed JWT must carry, and the whole feature stays
   switched off (404) until it is set.
4. Add the space to `CHAT_ALLOWED_SPACES` (e.g. `spaces/AAQA1234`, found in
   the space URL) and the people who may run write commands to
   `CHAT_ADMIN_EMAILS`. With no admins configured, write commands are refused.
5. Expose **only `/chat`** through your proxy or firewall. The rest of the
   dashboard stays on the VPN.

Security: `/chat` cannot use a session cookie - Google does not hold one - so
every request must carry a bearer JWT signed by
`chat@system.gserviceaccount.com` with this app's audience. The signature is
checked against Google's published certificates, then the issuer, audience and
expiry (`src/chat/verify.js`); the space allowlist, a human-sender check and a
per-space rate limit (20/min) come after that, and the admin allowlist after
that again. Anything that fails gets a 401 and never reaches the command
engine.
