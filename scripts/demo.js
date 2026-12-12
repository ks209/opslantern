'use strict';

/**
 * npm run demo - OpsLantern with a fictional fleet and a scripted incident.
 *
 * Starts twelve simulated services behind one local port, seeds a throwaway
 * database with a month of history, runs the real server.js against both, and
 * then plays scripts/demo/scenario.js on a loop.
 *
 * It must never touch a real installation, so:
 *   - the server runs with its working directory in a temp folder, where
 *     there is no .env for dotenv to pick up
 *   - its environment is built from scratch, not inherited: no webhook, no Chat
 *   - services, probes and the database all live in that temp folder
 *
 * DEMO_PORT (default 3100) and DEMO_FLEET_PORT (default 4100) move the ports.
 */

const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const bcrypt = require('bcryptjs');

const { createMockService } = require('./mock-service');
const { DAY, FLEET, buildOf, startedAt, initialBuild } = require('./demo/fleet');
const { phaseAt } = require('./demo/scenario');

const ROOT = path.join(__dirname, '..');
const PORT = parseInt(process.env.DEMO_PORT, 10) || 3100;
const FLEET_PORT = parseInt(process.env.DEMO_FLEET_PORT, 10) || 4100;
const FLEET_URL = `http://127.0.0.1:${FLEET_PORT}`;
const USER = 'demo';
const PASSWORD = 'demo';
const DOMAIN = 'lantern-shop.example'; // .example can never be a real registration

const say = (text) => console.log(`\x1b[33m[demo]\x1b[0m ${text}`);

/* --- the fleet ------------------------------------------------------------- */

function createFleet(anchor) {
  return new Map(FLEET.map((svc) => [svc.id, createMockService({
    ...svc,
    build: initialBuild(svc, anchor),
    startedAt: startedAt(svc, anchor),
    latencySec: svc.latencyMs / 1000,
    randomSpikes: false, // the scenario decides what breaks
  })]));
}

/** Stand-in for rdap.org, so the demo works offline. */
function rdapAnswer(anchor) {
  return {
    events: [
      { eventAction: 'registration', eventDate: new Date(anchor - 900 * DAY).toISOString() },
      { eventAction: 'expiration', eventDate: new Date(anchor + 212 * DAY).toISOString() },
    ],
    entities: [{ roles: ['registrar'], vcardArray: ['vcard', [['fn', {}, 'text', 'Example Registrar']]] }],
    status: ['client transfer prohibited'],
    nameservers: [{ ldhName: `ns1.${DOMAIN}` }, { ldhName: `ns2.${DOMAIN}` }],
  };
}

function createFleetServer(fleet, anchor) {
  return http.createServer((req, res) => {
    const [, first, rest = ''] = req.url.match(/^\/([^/?]+)(.*)$/) || [];
    if (first === 'rdap') {
      res.writeHead(200, { 'Content-Type': 'application/rdap+json' });
      return res.end(JSON.stringify(rdapAnswer(anchor)));
    }
    const service = fleet.get(first);
    if (service) return service.handle(req, res, rest);
    res.writeHead(404);
    return res.end();
  });
}

/* --- isolated configuration --------------------------------------------------- */

function writeConfig(dir) {
  const write = (name, value) => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, JSON.stringify(value, null, 2));
    return file;
  };
  return {
    services: write('services.json', FLEET.map((svc) => ({
      name: svc.name, url: `${FLEET_URL}/${svc.id}`, environment: 'demo', group: svc.group,
    }))),
    probes: write('probes.json', ['payments-service', 'checkout-service', 'identity-service'].map((id) => ({
      name: `${id.replace('-service', '')} reachable`,
      url: `${FLEET_URL}/${id}/actuator/health`,
      expectBody: '"status":"UP"',
      service: id,
    }))),
  };
}

/** The server's whole environment. Only what the OS needs is passed through. */
function buildEnv(dir, files, anchor) {
  const env = {};
  for (const key of ['PATH', 'SystemRoot', 'SystemDrive', 'TEMP', 'TMP', 'TMPDIR', 'HOME', 'USERPROFILE', 'TZ', 'LANG']) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  return {
    ...env,
    OPSLANTERN_DEMO: '1',
    DEMO_ANCHOR: String(anchor),
    PORT: String(PORT),
    SERVICES_FILE: files.services,
    PROBES_FILE: files.probes,
    DB_FILE: path.join(dir, 'demo.db'),
    ADMIN_USER: USER,
    ADMIN_PASSWORD_HASH: bcrypt.hashSync(PASSWORD, 8),
    SESSION_SECRET: `demo-${anchor}`,
    GCHAT_WEBHOOK_URL: '',
    CHAT_PROJECT_NUMBER: '',
    DIGEST_TIME: '',
    POLL_INTERVAL_MS: '5000', // six times faster than normal, to suit a short demo
    ACTUATOR_RETRIES: '0',
    PROBE_INTERVAL_MS: '10000',
    DOMAINS: DOMAIN,
    RDAP_BASE_URL: `${FLEET_URL}/rdap`,
    LOG_LEVEL: 'warn',
  };
}

/* --- running ------------------------------------------------------------------ */

function assertPortFree(port, variable) {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', () => reject(new Error(`Port ${port} is already in use. Set ${variable} to another one.`)));
    probe.listen(port, () => probe.close(resolve));
  });
}

async function waitUntilUp() {
  for (let i = 0; i < 60; i++) {
    try {
      if ((await fetch(`http://127.0.0.1:${PORT}/healthz`)).ok) return;
    } catch { /* not listening yet */ }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error('The dashboard did not start within 30 seconds.');
}

/** Apply the scenario once a second; acts only when the phase changes. */
function playScenario(fleet) {
  const began = Date.now();
  let current = null;
  return setInterval(() => {
    const { cycle, phase } = phaseAt((Date.now() - began) / 1000);
    const key = `${cycle}:${phase.id}`;
    if (key === current) return;
    current = key;
    if (phase.deploy) {
      const { service, version } = phase.deploy;
      fleet.get(service).deploy(buildOf(service, version, Date.now() - 20 * 60000));
    }
    for (const [id, service] of fleet) service.setFault(phase.faults[id]);
    say(phase.say);
  }, 1000);
}

async function main() {
  await assertPortFree(PORT, 'DEMO_PORT');
  await assertPortFree(FLEET_PORT, 'DEMO_FLEET_PORT');

  const anchor = Date.now();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opslantern-demo-'));
  const env = buildEnv(dir, writeConfig(dir), anchor);
  const fleet = createFleet(anchor);
  const fleetServer = createFleetServer(fleet, anchor);
  await new Promise((resolve) => fleetServer.listen(FLEET_PORT, '127.0.0.1', resolve));

  let child = null;
  let scenario = null;
  const cleanUp = (code) => {
    if (scenario) clearInterval(scenario);
    fleetServer.close();
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); } catch { /* the OS clears temp */ }
    process.exit(code);
  };

  say('Inventing a month of history...');
  const seeded = spawnSync(process.execPath, [path.join(__dirname, 'demo', 'seed.js')], { cwd: dir, env, stdio: 'inherit' });
  if (seeded.status !== 0) return cleanUp(1);

  child = spawn(process.execPath, [path.join(ROOT, 'server.js')], { cwd: dir, env, stdio: 'inherit' });
  child.on('exit', (code) => cleanUp(code || 0));
  // Ctrl+C reaches the server too; wait for it to close its database, then clean up.
  process.on('SIGINT', () => say('Stopping...'));
  process.on('SIGTERM', () => child.kill('SIGTERM'));

  try {
    await waitUntilUp();
  } catch (err) {
    console.error(err.message);
    child.kill();
    return undefined;
  }

  console.log(`\n  OpsLantern demo   http://localhost:${PORT}\n  Sign in with      ${USER} / ${PASSWORD}\n  Stop with         Ctrl+C\n`);
  say('An incident starts in 45 seconds and repeats every 10 minutes.');
  scenario = playScenario(fleet);
  return undefined;
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}

module.exports = { main, createFleet, createFleetServer, writeConfig, buildEnv };
