<p align="center">
  <img src="public/img/logo.svg" width="88" alt="">
</p>

<h1 align="center">OpsLantern</h1>

<p align="center">
  One dashboard for a whole fleet of Spring Boot services.<br>
  It tells you what broke, and what was deployed just before it did.
</p>

<p align="center">
  <img src="https://img.shields.io/badge/node-%E2%89%A518-35b87a" alt="Node 18 or newer">
  <img src="https://img.shields.io/badge/runtime_dependencies-6-e3a008" alt="6 runtime dependencies">
  <img src="https://img.shields.io/badge/build_step-none-4c8dff" alt="No build step">
</p>

<p align="center"><img src="docs/demo.gif" width="900" alt="Errors rise after a deploy, and the alerts name that deploy"></p>

```
payments-service is DOWN (Health endpoint reports DOWN) (deployed v2.4.0 1m before)
```

## Try it in one minute

You don't need any Spring services. Pick whichever way suits you.

### Without Node.js: download one file

| Your computer | Download |
|---|---|
| Windows 10 or 11 (64-bit) | [OpsLantern-windows.cmd](https://github.com/ks209/opslantern/releases/latest/download/OpsLantern-windows.cmd) |
| Mac with Apple silicon | [OpsLantern-mac-apple-silicon.command](https://github.com/ks209/opslantern/releases/latest/download/OpsLantern-mac-apple-silicon.command) |
| Mac with Intel | [OpsLantern-mac-intel.command](https://github.com/ks209/opslantern/releases/latest/download/OpsLantern-mac-intel.command) |
| Linux (x64) | [OpsLantern-linux-x64.sh](https://github.com/ks209/opslantern/releases/latest/download/OpsLantern-linux-x64.sh) |
| Linux (ARM64) | [OpsLantern-linux-arm64.sh](https://github.com/ks209/opslantern/releases/latest/download/OpsLantern-linux-arm64.sh) |

1. Move the file into a folder of its own. Your settings and data are kept next to it.
2. Start it:
   - **Windows:** double-click it. The file is not signed, so if SmartScreen
     appears, choose **More info**, then **Run anyway**.
   - **macOS and Linux:** open a terminal in that folder and run it with `sh`,
     for example `sh OpsLantern-linux-x64.sh`.
3. Type `1` for the demo, or `2` to monitor your own services.

Node.js is packed inside, so nothing gets installed
([details and uninstalling](docs/deployment.md#single-file-builds)).

### Without Node.js: Docker

```bash
docker run --rm -it -p 3100:3100 node:22 sh -c "git clone --depth 1 https://github.com/ks209/opslantern && cd opslantern && npm ci && npm run demo"
```

### With Node.js 18 or newer

```bash
git clone https://github.com/ks209/opslantern
cd opslantern
npm install
npm run demo
```

### What you will see

Open <http://localhost:3100> and sign in with `demo` / `demo`. You get twelve
invented services with a month of history. After 45 seconds an incident plays
out:

| Time | What happens | Where to look |
|---|---|---|
| 0:45 | `payments-service` 2.4.0 rolls out | Deployments |
| 1:00 | Errors climb and the connection pool fills up | Overview, Service Detail |
| 1:45 | It loses its database and goes DOWN, and checkout suffers too | Alerts, Dependencies, TV Mode |
| 2:45 | Rollback to 2.3.1, and the alerts start to clear | Alerts, SLOs |

It repeats every ten minutes. The demo uses a temporary database and ignores
your `.env` and `services.json`, so it is safe to run next to a real install.

## Why it exists

Spring Boot Actuator already knows almost everything about a service: health,
heap, connection pool, request counts, build version. It tells you one service
at a time, though, and only if you ask. OpsLantern asks every service, every
30 seconds, remembers the answers, and speaks up when something changes.

It runs as one Node process with one SQLite file. There is nothing to install
on the services themselves beyond exposing Actuator.

## What it does

- **Links alerts to deploys.** It notices restarts and new builds by itself and names them in the alert. No CI integration needed.
- **Names the cause.** "Dependency `db` on payments-service is DOWN" instead of only "payments-service is DOWN".
- **Tracks SLOs.** Availability and error budget per service and per group, over 24 hours, 7 days or 30 days.
- **Goes deep on one service.** JVM memory, garbage collection, HikariCP pool, busiest endpoints, and thread dumps on demand.
- **Answers in Google Chat.** Check status, acknowledge, mute, or raise a log level. Log changes are admin-only, audited, and undo themselves.
- **Checks from the outside.** Endpoint probes time DNS, TCP, TLS and server response separately. Certificate and domain expiry are covered too.
- **Looks good on a wall.** TV mode puts problems first, with a live alert ticker.

[Every page in detail →](docs/features.md)

## How it compares

| | OpsLantern | Spring Boot Admin | Prometheus + Grafana |
|---|---|---|---|
| Changes to your services | Expose Actuator | Add the client library, or use service discovery | Add the Prometheus registry |
| What you run | One file, or one Node process with SQLite | A Spring Boot app you build and deploy | Prometheus, Grafana and Alertmanager |
| Alerts name the deploy before them | Yes, detected by itself | No | Only if you build it |
| SLOs and error budgets | Built in | No | With extra rules and dashboards |
| Log levels on a running service | Yes, audited, from the page or Google Chat | Yes | No |
| Scale | One instance, dozens of services | Large fleets | Very large fleets |

Pick Prometheus and Grafana if you need long-term metrics at scale or already run
them. OpsLantern is for teams who want answers about a Spring Boot fleet in
minutes, with nothing new to operate.

## How it works

```mermaid
flowchart LR
  S["Spring Boot services"] -->|"Actuator, every 30s"| P["Poller"]
  X["Certificates, domains, endpoints"] --> M["Monitors"]
  P --> D["Deploy detection"]
  P --> A["Alert engine"]
  M --> A
  D --> Q[("SQLite")]
  P --> Q
  A --> Q
  A --> G["Google Chat"]
  Q --> W["Express API + dashboard"]
  P --> W
  G -->|"Signed commands"| W
```

Three decisions shape it:

- **Plain HTML, CSS and JavaScript.** No framework and no bundler, so there is no build to break.
- **SQLite, not a time-series database.** History cleans up after itself under a size cap. The trade-off is that it runs as a single instance.
- **Unknown is not bad.** A missing metric never opens or closes an alert, which keeps a slow network from causing noise.

## Use it with your services

Expose Actuator on each service:

```yaml
management:
  endpoints:
    web:
      exposure:
        include: health,info,metrics,loggers,scheduledtasks,env,threaddump
  endpoint:
    health:
      show-details: always
  metrics:
    distribution:
      percentiles:
        http.server.requests: 0.95, 0.99   # enables P95/P99
```

**Without Node.js,** start the downloaded file and type `2`. It asks for a
password, then runs on <http://localhost:3000>. For a server, see
[running with Docker](docs/deployment.md#running-with-docker).

**With Node.js,** choose a password and start:

```bash
npm run setup      # asks for a password, writes .env
npm start          # http://localhost:3000
```

Sign in as `admin` and add your services on the **Endpoints** page. **Test**
tells you what each one exposes and what is missing before you save it. If you
prefer files, copy `services.example.json` to `services.json` and edit that.

Anything a service doesn't expose simply shows as "—".

> **Keep it on a private network.** OpsLantern can change log levels on running
> services and shows JVM internals. Put it behind a VPN. Only `/chat` is meant
> to be reachable from outside, and it accepts only requests signed by Google.

## Roadmap

Ideas that are next, and good places to help:

- Slack and Microsoft Teams alerts, next to Google Chat
- Finding services through Eureka or Kubernetes instead of listing them
- Exporting SLO reports as CSV

Have another idea? [Open an issue](https://github.com/ks209/opslantern/issues/new).
Pull requests are welcome; look for issues labelled
[good first issue](https://github.com/ks209/opslantern/labels/good%20first%20issue).

## Documentation

- [Configuration](docs/configuration.md): services, alert rules, probes, certificates, SLOs
- [Deployment](docs/deployment.md): Docker, PM2, nginx, security notes
- [Google Chat commands](docs/google-chat.md)
- [API reference](docs/api.md)
- [Project structure](docs/project-structure.md)

Run the tests with `npm test`.

## Licence

[MIT](LICENSE)

If OpsLantern saves you a search through deploy logs during an incident, a ⭐
helps other Spring Boot teams find it.
