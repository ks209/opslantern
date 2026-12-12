'use strict';

/**
 * The incident that plays in the demo: a bad deploy of payments-service
 * exhausts its connection pool, drags checkout down with it, takes the
 * database connection out, and is fixed by a rollback.
 *
 * Pure: phaseAt() maps elapsed time to what should be true at that moment.
 * The launcher applies it. It repeats every CYCLE_SEC. That is ten minutes
 * because "Service Restarted" only clears five minutes after the rollback.
 */

const CYCLE_SEC = 600;

const PHASES = [
  { at: 0, id: 'calm', say: 'All quiet. Twelve services, healthy traffic.', faults: {} },
  {
    at: 45, id: 'deploy', say: 'payments-service 2.4.0 rolls out.',
    deploy: { service: 'payments-service', version: '2.4.0' },
    faults: {},
  },
  {
    at: 60, id: 'errors', say: 'Errors climb and the connection pool fills up.',
    faults: {
      'payments-service': { errorRate: 0.22, latencySec: 1.4, cpu: 0.58, heap: 0.74, poolActive: 10, poolPending: 7 },
      'checkout-service': { errorRate: 0.06, latencySec: 0.62 },
    },
  },
  {
    at: 105, id: 'down', say: 'payments-service loses its database and goes DOWN.',
    faults: {
      'payments-service': {
        errorRate: 0.6, latencySec: 2.8, cpu: 0.64, heap: 0.8, poolActive: 10, poolPending: 9,
        down: { db: 'SQLTransientConnectionException: HikariPool-1 - Connection is not available, request timed out after 30000ms' },
      },
      'checkout-service': { errorRate: 0.17, latencySec: 1.2 },
    },
  },
  {
    at: 165, id: 'rollback', say: 'Rollback to 2.3.1. Alerts start resolving.',
    deploy: { service: 'payments-service', version: '2.3.1' },
    faults: {},
  },
];

/** The phase in effect `elapsedSec` after the scenario started, and which cycle it is. */
function phaseAt(elapsedSec) {
  const t = Math.max(0, elapsedSec);
  const cycle = Math.floor(t / CYCLE_SEC);
  const inCycle = t % CYCLE_SEC;
  let phase = PHASES[0];
  for (const candidate of PHASES) if (inCycle >= candidate.at) phase = candidate;
  return { cycle, phase };
}

module.exports = { CYCLE_SEC, PHASES, phaseAt };
