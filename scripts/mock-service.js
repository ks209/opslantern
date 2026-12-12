'use strict';

/**
 * Mock Spring Boot Actuator service - for local demos and testing the
 * dashboard without real microservices. Uses only Node's http module.
 *
 * Usage:
 *   node scripts/mock-service.js [port] [name]
 *   npm run mock                          # defaults to port 8080
 *
 * Simulates: /actuator/health, /actuator/info, /actuator/env,
 * /actuator/metrics/{name}, /actuator/loggers (GET + POST),
 * /actuator/scheduledtasks, /actuator/threaddump
 *
 * Set MOCK_DOWN=1 to simulate an outage (health returns 503 DOWN).
 *
 * Also a module: createMockService() returns one simulated service without
 * opening a port. scripts/demo.js runs a whole fleet of them behind one server
 * and drives setFault() / deploy() from a script.
 */

const http = require('http');

function json(res, code, body) {
  const text = JSON.stringify(body);
  res.writeHead(code, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(text) });
  res.end(text);
}

const URIS = { '/api/users': 0.3, '/api/orders': 0.25, '/api/products': 0.2, '/api/payments': 0.15, '/actuator/health': 0.1 };

const DEFAULT_DEPENDENCIES = {
  db: { database: 'PostgreSQL', validationQuery: 'isValid()' },
  diskSpace: { total: 250790436864, free: 100316174745, threshold: 10485760 },
  ping: null,
};

/**
 * One simulated service.
 *
 * @param {object} opts
 * @param {string} opts.name
 * @param {{version:string, commit:string, time:string}} opts.build
 * @param {number} [opts.startedAt]       epoch ms the "JVM" started
 * @param {object} [opts.uris]            endpoint -> share of traffic
 * @param {object} [opts.dependencies]    health component -> details (or null)
 * @param {number} [opts.rps]             average request rate; default wanders 15-50
 * @param {number} [opts.latencySec]      average response time
 * @param {number} [opts.cpu]             baseline process CPU, 0-1
 * @param {number} [opts.heap]            baseline heap usage, 0-1
 * @param {number} [opts.diskUsed]        fixed disk usage, 0-1; default wanders
 * @param {boolean} [opts.randomSpikes]   start 30s error spikes at random
 * @param {() => boolean} [opts.isDown]   force health to report DOWN
 * @param {string} [opts.logTag]          prefix for logger-change messages
 */
function createMockService(opts) {
  const { name } = opts;
  const uris = opts.uris || URIS;
  const dependencies = opts.dependencies || DEFAULT_DEPENDENCIES;
  const randomSpikes = opts.randomSpikes !== false;
  const isDown = opts.isDown || (() => false);

  /* --- simulated state -------------------------------------------------- */

  let build = { ...opts.build };
  let started = opts.startedAt || Date.now();
  // Offsets the sine waves so a fleet does not breathe in unison.
  const phase = [...name].reduce((sum, ch) => sum + ch.charCodeAt(0), 0) * 1000;
  const wave = (periodMs) => Math.abs(Math.sin((Date.now() + phase) / periodMs));
  const heapMax = 512 * 1024 * 1024;

  /**
   * What is currently wrong, if anything:
   * { errorRate, latencySec, cpu, heap, poolActive, poolPending, down: { component: 'error text' } }
   */
  let fault = {};

  let sim;
  function resetCounters() {
    sim = {
      last: Date.now(),
      totals: { requests: 0, errors: 0, timeSec: 0 },
      gc: { count: 0, totalSec: 0 },
      errorSpikeUntil: 0,
    };
  }
  resetCounters();
  // A service that claims to have been up for days needs the totals to match.
  if (opts.startedAt && opts.rps) {
    const upSec = Math.max(0, (Date.now() - opts.startedAt) / 1000);
    sim.totals.requests = upSec * opts.rps;
    sim.totals.errors = sim.totals.requests * 0.002;
    sim.totals.timeSec = sim.totals.requests * (opts.latencySec || 0.055);
    sim.gc.count = upSec / 20;
    sim.gc.totalSec = sim.gc.count * 0.015;
  }

  /** Advance counters based on elapsed wall-clock time (random-walk traffic). */
  function advance() {
    const now = Date.now();
    const dt = Math.min(120, (now - sim.last) / 1000);
    sim.last = now;
    if (dt <= 0) return;

    // Occasionally start a 30s error spike so the alerting has something to chew on.
    if (randomSpikes && now > sim.errorSpikeUntil && Math.random() < 0.02) sim.errorSpikeUntil = now + 30000;
    const inSpike = now < sim.errorSpikeUntil;

    const rate = opts.rps
      ? opts.rps * (0.75 + 0.4 * wave(60000) + Math.random() * 0.1)
      : 15 + 25 * wave(60000) + Math.random() * 10; // req/s
    const n = rate * dt;
    const errorShare = fault.errorRate != null ? fault.errorRate : inSpike ? 0.08 : (randomSpikes ? 0.004 : 0.001) * Math.random();
    const latency = fault.latencySec != null ? fault.latencySec : opts.latencySec || 0.055;
    sim.totals.requests += n;
    sim.totals.errors += n * errorShare;
    sim.totals.timeSec += n * latency * (0.6 + Math.random() * 0.8);
    sim.gc.count += dt / 20;
    sim.gc.totalSec += (dt / 20) * 0.015;
  }

  const cpu = () => Math.min(0.98, (fault.cpu != null ? fault.cpu : opts.cpu != null ? opts.cpu : 0.12)
    + (opts.cpu != null ? 0.12 : 0.45) * wave(90000) + Math.random() * (opts.cpu != null ? 0.04 : 0.1));
  const heapUsed = () => Math.floor(heapMax * Math.min(0.99, (fault.heap != null ? fault.heap : opts.heap != null ? opts.heap : 0.35)
    + (opts.heap != null ? 0.12 : 0.4) * wave(120000) + Math.random() * 0.05));
  const threads = () => Math.floor(42 + 18 * wave(45000) + Math.random() * 5);

  const diskTotal = 250 * 1024 ** 3;
  const diskFree = () => Math.floor(diskTotal * (opts.diskUsed != null ? 1 - opts.diskUsed : 0.1 + 0.3 * wave(300000)));
  const hikariMax = 10;
  const hikariActive = () => (fault.poolActive != null
    ? fault.poolActive
    : Math.floor(2 + 5 * wave(70000) + Math.random() * 2));

  const loggers = {
    ROOT: { configuredLevel: 'INFO', effectiveLevel: 'INFO' },
    'com.example': { configuredLevel: null, effectiveLevel: 'INFO' },
    'com.example.api': { configuredLevel: null, effectiveLevel: 'INFO' },
    'com.example.api.controller': { configuredLevel: null, effectiveLevel: 'INFO' },
    'com.example.service': { configuredLevel: null, effectiveLevel: 'INFO' },
    'com.example.repository': { configuredLevel: null, effectiveLevel: 'INFO' },
    'org.springframework': { configuredLevel: 'WARN', effectiveLevel: 'WARN' },
    'org.springframework.web': { configuredLevel: null, effectiveLevel: 'WARN' },
    'org.springframework.security': { configuredLevel: null, effectiveLevel: 'WARN' },
    'org.hibernate': { configuredLevel: 'WARN', effectiveLevel: 'WARN' },
    'org.hibernate.SQL': { configuredLevel: null, effectiveLevel: 'WARN' },
    'com.zaxxer.hikari': { configuredLevel: null, effectiveLevel: 'INFO' },
  };

  const latencyFactor = () => (fault.latencySec != null ? fault.latencySec : opts.latencySec || 0.055) / 0.055;

  /* --- metric documents -------------------------------------------------- */

  function metricDoc(name, statValues, tags) {
    return {
      name,
      baseUnit: null,
      measurements: Object.entries(statValues).map(([statistic, value]) => ({ statistic, value })),
      availableTags: tags || [],
    };
  }

  function getTag(query, key) {
    const params = new URLSearchParams(query || '');
    for (const tag of params.getAll('tag')) {
      const [k, ...rest] = tag.split(':');
      if (k === key) return rest.join(':');
    }
    return null;
  }

  function metrics(metricName, query) {
    advance();
    switch (metricName) {
      case 'process.uptime':
        return metricDoc(metricName, { VALUE: (Date.now() - started) / 1000 });
      case 'process.cpu.usage':
        return metricDoc(metricName, { VALUE: cpu() });
      case 'system.cpu.usage':
        return metricDoc(metricName, { VALUE: Math.min(0.99, cpu() + 0.1) });
      case 'jvm.memory.used': {
        const area = getTag(query, 'area');
        return metricDoc(metricName, { VALUE: area === 'nonheap' ? 96 * 1024 * 1024 + Math.random() * 8e6 : heapUsed() });
      }
      case 'jvm.memory.max':
        return metricDoc(metricName, { VALUE: getTag(query, 'area') === 'nonheap' ? -1 : heapMax });
      case 'jvm.memory.committed':
        return metricDoc(metricName, { VALUE: heapMax * 0.75 });
      case 'jvm.threads.live':
        return metricDoc(metricName, { VALUE: threads() });
      case 'jvm.threads.peak':
        return metricDoc(metricName, { VALUE: 80 });
      case 'jvm.gc.pause':
        return metricDoc(metricName, { COUNT: Math.floor(sim.gc.count), TOTAL_TIME: sim.gc.totalSec, MAX: 0.08 });
      case 'jvm.gc.memory.allocated':
        return metricDoc(metricName, { COUNT: sim.totals.requests * 150000 });
      case 'http.server.requests': {
        const outcome = getTag(query, 'outcome');
        const uri = getTag(query, 'uri');
        if (outcome === 'SERVER_ERROR') {
          return metricDoc(metricName, { COUNT: Math.floor(sim.totals.errors), TOTAL_TIME: sim.totals.errors * 0.2, MAX: 0.5 });
        }
        if (uri) {
          const share = uris[uri] || 0.05;
          const count = Math.floor(sim.totals.requests * share);
          return metricDoc(metricName, { COUNT: count, TOTAL_TIME: count * (0.02 + share * 0.1), MAX: 0.4 });
        }
        return metricDoc(
          metricName,
          { COUNT: Math.floor(sim.totals.requests), TOTAL_TIME: sim.totals.timeSec, MAX: 0.35 + Math.random() * 0.3 },
          [
            { tag: 'uri', values: Object.keys(uris) },
            { tag: 'outcome', values: ['SUCCESS', 'SERVER_ERROR', 'CLIENT_ERROR'] },
          ]
        );
      }
      case 'http.server.requests.percentile': {
        const phi = getTag(query, 'phi');
        return metricDoc(metricName, { VALUE: (phi === '0.99' ? 0.18 + Math.random() * 0.1 : 0.09 + Math.random() * 0.05) * latencyFactor() });
      }
      case 'disk.free':
        return metricDoc(metricName, { VALUE: diskFree() });
      case 'disk.total':
        return metricDoc(metricName, { VALUE: diskTotal });
      case 'hikaricp.connections.active':
        return metricDoc(metricName, { VALUE: hikariActive() });
      case 'hikaricp.connections.idle':
        return metricDoc(metricName, { VALUE: Math.max(0, hikariMax - hikariActive() - 2) });
      case 'hikaricp.connections.max':
        return metricDoc(metricName, { VALUE: hikariMax });
      case 'hikaricp.connections.min':
        return metricDoc(metricName, { VALUE: 2 });
      case 'hikaricp.connections.pending':
        return metricDoc(metricName, { VALUE: fault.poolPending != null ? fault.poolPending : randomSpikes && Math.random() < 0.1 ? Math.ceil(Math.random() * 3) : 0 });
      case 'hikaricp.connections.timeout':
        return metricDoc(metricName, { COUNT: Math.floor(sim.totals.requests / 50000) });
      case 'hikaricp.connections.acquire': {
        const n = Math.floor(sim.totals.requests * 0.6);
        return metricDoc(metricName, { COUNT: n, TOTAL_TIME: n * 0.002, MAX: 0.05 });
      }
      case 'jvm.gc.overhead':
        return metricDoc(metricName, { VALUE: 0.005 + Math.random() * 0.03 });
      case 'system.load.average.1m':
        return metricDoc(metricName, { VALUE: 0.5 + 2.5 * Math.abs(Math.sin(Date.now() / 100000)) });
      case 'system.cpu.count':
        return metricDoc(metricName, { VALUE: 8 });
      case 'jvm.classes.loaded':
        return metricDoc(metricName, { VALUE: 15000 + Math.floor(Math.random() * 500) });
      case 'jvm.threads.daemon':
        return metricDoc(metricName, { VALUE: 24 });
      case 'tomcat.sessions.active.current':
        return metricDoc(metricName, { VALUE: Math.floor(10 + 40 * Math.random()) });
      case 'process.files.open':
        return metricDoc(metricName, { VALUE: 280 + Math.floor(Math.random() * 60) });
      case 'process.files.max':
        return metricDoc(metricName, { VALUE: 10240 });
      case 'logback.events': {
        const level = getTag(query, 'level');
        // In a scripted fleet every failed request logs an error.
        const errors = randomSpikes ? sim.totals.requests * 0.002 : sim.totals.errors;
        const base = Math.floor(level === 'error' ? errors : sim.totals.requests * 0.2);
        return metricDoc(metricName, { COUNT: base });
      }
      case 'jvm.gc.live.data.size':
        return metricDoc(metricName, { VALUE: 110 * 1024 * 1024 });
      case 'jvm.gc.max.data.size':
        return metricDoc(metricName, { VALUE: 400 * 1024 * 1024 });
      default:
        return null;
    }
  }

  /* --- scheduled tasks ---------------------------------------------------- */

  function scheduledTasks() {
    const now = Date.now();
    const mkExec = (agoMs, ok) => ({
      time: new Date(now - agoMs).toISOString(),
      status: ok ? 'SUCCESS' : 'ERROR',
      ...(ok ? {} : { exception: { type: 'java.lang.IllegalStateException', message: 'simulated failure' } }),
    });
    return {
      cron: [
        {
          runnable: { target: 'com.example.jobs.ReportJob.generateDailyReport' },
          expression: '0 0 2 * * *',
          lastExecution: mkExec(3600e3, true),
          nextExecution: { time: new Date(now + 7200e3).toISOString() },
        },
        {
          runnable: { target: 'com.example.jobs.CleanupJob.purgeExpiredTokens' },
          expression: '0 */15 * * * *',
          lastExecution: mkExec(300e3, Math.random() > 0.2),
          nextExecution: { time: new Date(now + 600e3).toISOString() },
        },
      ],
      fixedRate: [
        {
          runnable: { target: 'com.example.jobs.SyncJob.syncInventory' },
          initialDelay: 0,
          interval: 60000,
          lastExecution: mkExec(20e3, true),
          nextExecution: { time: new Date(now + 40e3).toISOString() },
        },
      ],
      fixedDelay: [
        {
          runnable: { target: 'com.example.jobs.QueueDrainJob.drainDeadLetters' },
          initialDelay: 5000,
          interval: 120000,
          lastExecution: mkExec(90e3, true),
          nextExecution: { time: new Date(now + 30e3).toISOString() },
        },
      ],
      custom: [],
    };
  }

  /* --- thread dump --------------------------------------------------------- */

  function threadDump() {
    const frame = (className, methodName, fileName, lineNumber) => ({ className, methodName, fileName, lineNumber, nativeMethod: false });
    const pool = [
      frame('com.zaxxer.hikari.pool.HikariPool', 'getConnection', 'HikariPool.java', 181),
      frame('com.example.repository.OrderRepository', 'findById', 'OrderRepository.java', 64),
      frame('com.example.api.controller.OrderController', 'get', 'OrderController.java', 41),
    ];
    const idle = [
      frame('jdk.internal.misc.Unsafe', 'park', 'Unsafe.java', -2),
      frame('java.util.concurrent.ThreadPoolExecutor', 'getTask', 'ThreadPoolExecutor.java', 1070),
    ];
    const busy = [
      frame('sun.nio.ch.SocketDispatcher', 'read0', 'SocketDispatcher.java', -2),
      frame('org.postgresql.core.PGStream', 'receiveChar', 'PGStream.java', 469),
      frame('com.example.service.OrderService', 'load', 'OrderService.java', 88),
    ];
    const mk = (threadId, threadName, threadState, stackTrace) => ({ threadId, threadName, threadState, stackTrace });
    const starved = fault.poolPending || 0; // threads stuck waiting for a connection
    const out = [
      mk(1, 'main', 'WAITING', idle),
      mk(12, 'HikariPool-1 housekeeper', 'TIMED_WAITING', idle),
      mk(14, 'scheduling-1', 'TIMED_WAITING', idle),
    ];
    for (let i = 1; i <= 20; i++) {
      const [state, stack] = i <= starved ? ['BLOCKED', pool] : i <= starved + 4 ? ['RUNNABLE', busy] : ['WAITING', idle];
      out.push(mk(30 + i, `http-nio-8080-exec-${i}`, state, stack));
    }
    return { threads: out };
  }

  /* --- request handling ------------------------------------------------------ */

  function info() {
    return {
      app: { name, description: 'Mock actuator service for dashboard testing' },
      build: {
        artifact: name.toLowerCase().replace(/\s+/g, '-'),
        name,
        version: build.version,
        time: build.time,
        group: 'com.example',
      },
      git: { branch: 'main', commit: { id: build.commit, time: build.time } },
    };
  }

  function health() {
    const down = { ...(isDown() ? { db: 'Connection refused' } : {}), ...(fault.down || {}) };
    const components = {};
    for (const [key, details] of Object.entries(dependencies)) {
      components[key] = down[key]
        ? { status: 'DOWN', details: { error: down[key] } }
        : { status: 'UP', ...(details ? { details } : {}) };
    }
    return { status: Object.keys(down).length ? 'DOWN' : 'UP', components };
  }

  /** Answer one request. `url` is the path below this service's base URL. */
  function handle(req, res, url) {
    const [pathname, query] = url.split('?');

    if (pathname === '/actuator/health') {
      const doc = health();
      return json(res, doc.status === 'UP' ? 200 : 503, doc);
    }

    if (pathname === '/actuator/info') {
      return json(res, 200, info());
    }

    if (pathname === '/actuator/threaddump') {
      return json(res, 200, threadDump());
    }

    if (pathname === '/actuator/env') {
      return json(res, 200, { activeProfiles: ['production', 'metrics'], propertySources: [] });
    }

    if (pathname === '/actuator/scheduledtasks') {
      return json(res, 200, scheduledTasks());
    }

    if (pathname === '/actuator/loggers' && req.method === 'GET') {
      return json(res, 200, { levels: ['OFF', 'ERROR', 'WARN', 'INFO', 'DEBUG', 'TRACE'], loggers });
    }

    if (pathname.startsWith('/actuator/loggers/') && req.method === 'POST') {
      const loggerName = decodeURIComponent(pathname.substring('/actuator/loggers/'.length));
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        try {
          const { configuredLevel } = JSON.parse(body || '{}');
          const entry = loggers[loggerName] || (loggers[loggerName] = { configuredLevel: null, effectiveLevel: 'INFO' });
          entry.configuredLevel = configuredLevel || null;
          entry.effectiveLevel = configuredLevel || 'INFO';
          console.log(`[${opts.logTag || name}] logger ${loggerName} -> ${configuredLevel || 'inherited'}`);
          res.writeHead(204);
          res.end();
        } catch {
          json(res, 400, { error: 'bad body' });
        }
      });
      return;
    }

    if (pathname.startsWith('/actuator/metrics/')) {
      const metricName = decodeURIComponent(pathname.substring('/actuator/metrics/'.length));
      const doc = metrics(metricName, query);
      return doc ? json(res, 200, doc) : json(res, 404, { error: 'metric not found' });
    }

    if (pathname === '/actuator/metrics') {
      return json(res, 200, {
        names: [
          'process.uptime', 'process.cpu.usage', 'system.cpu.usage', 'system.cpu.count',
          'system.load.average.1m', 'jvm.memory.used', 'jvm.memory.max', 'jvm.memory.committed',
          'jvm.threads.live', 'jvm.threads.peak', 'jvm.threads.daemon', 'jvm.classes.loaded',
          'jvm.gc.pause', 'jvm.gc.overhead', 'jvm.gc.live.data.size', 'jvm.gc.max.data.size',
          'jvm.gc.memory.allocated', 'http.server.requests', 'disk.free', 'disk.total',
          'hikaricp.connections.active', 'hikaricp.connections.idle', 'hikaricp.connections.max',
          'hikaricp.connections.min', 'hikaricp.connections.pending', 'hikaricp.connections.timeout',
          'hikaricp.connections.acquire', 'tomcat.sessions.active.current',
          'process.files.open', 'process.files.max', 'logback.events',
        ],
      });
    }

    json(res, 404, { error: 'not found' });
  }

  return {
    name,
    handle,
    info,
    /** Replace the current fault; call with nothing to recover. */
    setFault(next = {}) { fault = next; },
    /** Restart on a new build, the way a rollout looks from outside: uptime and counters reset. */
    deploy(nextBuild) {
      build = { ...nextBuild };
      started = Date.now();
      resetCounters();
    },
  };
}

/* --- command line ----------------------------------------------------------- */

function main() {
  const port = parseInt(process.argv[2], 10) || 8080;
  const name = process.argv[3] || `mock-service-${port}`;
  const service = createMockService({
    name,
    build: { version: `1.${port % 10}.3`, commit: 'a1b2c3d4e5f6', time: '2026-07-01T10:15:30.000Z' },
    isDown: () => process.env.MOCK_DOWN === '1',
    logTag: `mock:${port}`,
  });
  http.createServer((req, res) => service.handle(req, res, req.url))
    .listen(port, () => console.log(`[mock] "${name}" listening on http://localhost:${port}/actuator/health`));
}

if (require.main === module) main();

module.exports = { createMockService };
