'use strict';

/**
 * The fictional fleet behind `npm run demo`: an online shop with twelve
 * services in four groups. Every name, version and number here is invented.
 *
 * Pure data plus helpers, so the launcher, the history seeder and the tests
 * all agree on what the fleet looks like.
 */

const DAY = 86400000;

const DB = { database: 'PostgreSQL', validationQuery: 'isValid()' };
const DISK = { total: 268435456000, free: 161061273600, threshold: 10485760 };

/** Component sets a service can report in /actuator/health. */
const deps = (...extra) => ({
  db: DB,
  diskSpace: DISK,
  ping: null,
  ...Object.fromEntries(extra.map((key) => [key, key === 'redis' ? { version: '7.2.4' } : null])),
});

const service = (id, group, version, upDays, rps, latencyMs, uris, dependencies, more = {}) => ({
  id, name: id, group, version, upDays, rps, latencyMs, uris, dependencies,
  cpu: 0.14, heap: 0.42, diskUsed: 0.46, ...more,
});

const FLEET = [
  service('payments-service', 'Payments', '2.3.1', 11.2, 64, 72,
    { '/api/payments': 0.55, '/api/payments/{id}': 0.3, '/api/refunds': 0.15 }, deps('redis', 'kafka'), { cpu: 0.22, heap: 0.5 }),
  service('wallet-service', 'Payments', '1.18.0', 18.6, 41, 38,
    { '/api/wallets/{id}': 0.7, '/api/wallets/{id}/topup': 0.3 }, deps('redis')),
  service('ledger-service', 'Payments', '3.0.4', 26.1, 33, 55,
    { '/api/entries': 0.8, '/api/balances/{id}': 0.2 }, deps('kafka'), { heap: 0.55 }),
  service('checkout-service', 'Commerce', '4.7.2', 6.4, 58, 96,
    { '/api/checkout': 0.6, '/api/carts/{id}': 0.4 }, deps('redis', 'kafka'), { cpu: 0.25 }),
  service('catalog-service', 'Commerce', '5.2.0', 9.3, 122, 24,
    { '/api/products/{id}': 0.75, '/api/categories': 0.25 }, deps('redis'), { cpu: 0.3 }),
  service('search-service', 'Commerce', '2.9.5', 14.8, 88, 47,
    { '/api/search': 0.85, '/api/suggest': 0.15 }, deps('elasticsearch'), { cpu: 0.36, heap: 0.58 }),
  service('identity-service', 'Customer', '1.31.2', 22.0, 76, 31,
    { '/api/login': 0.35, '/api/token': 0.65 }, deps('redis')),
  service('notification-service', 'Customer', '2.1.8', 8.7, 19, 64,
    { '/api/notifications': 1 }, deps('kafka', 'mail')),
  service('loyalty-service', 'Customer', '0.14.3', 4.2, 12, 42,
    { '/api/points/{id}': 0.8, '/api/rewards': 0.2 }, deps('redis')),
  service('inventory-service', 'Logistics', '3.4.1', 16.5, 47, 35,
    { '/api/stock/{sku}': 0.9, '/api/reservations': 0.1 }, deps('kafka')),
  service('shipping-service', 'Logistics', '2.0.9', 12.9, 15, 118,
    { '/api/shipments': 0.6, '/api/rates': 0.4 }, deps('kafka')),
  // Nearly full on purpose: one long-running alert so the page is never empty.
  service('media-service', 'Logistics', '1.6.7', 29.4, 27, 83,
    { '/api/images/{id}': 1 }, deps(), { diskUsed: 0.92 }),
];

/** Deterministic fake commit id, so the seeded history and the live mock match. */
function commitOf(id, version) {
  let h = 2166136261;
  for (const ch of `${id}@${version}`) h = Math.imul(h ^ ch.charCodeAt(0), 16777619) >>> 0;
  return (h.toString(16).padStart(8, '0') + Math.imul(h, 2654435761 | 0).toString(16).replace('-', '')).slice(0, 12).padEnd(12, '0');
}

/** The build a service runs; `builtAt` is epoch ms. */
function buildOf(id, version, builtAt) {
  return { version, commit: commitOf(id, version), time: new Date(builtAt).toISOString() };
}

/** When a service's current process started, relative to the demo's anchor time. */
const startedAt = (svc, anchor) => Math.round(anchor - svc.upDays * DAY);

/** The build running at boot: built 20 minutes before it was rolled out. */
const initialBuild = (svc, anchor) => buildOf(svc.id, svc.version, startedAt(svc, anchor) - 20 * 60000);

module.exports = { DAY, FLEET, buildOf, startedAt, initialBuild };
