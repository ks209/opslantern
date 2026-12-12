'use strict';

/**
 * Applies edits to services.json / probes.json to the running process.
 *
 * config.reload() mutates its arrays in place, then every module holding
 * per-service state adds what is new and drops what is gone. Synchronous on
 * purpose: no poll can observe a half-applied configuration.
 */

const config = require('./config');
const db = require('./db');
const logger = require('./logger');
const poller = require('./poller');
const sslMonitor = require('./sslMonitor');
const probes = require('./probes');
const domainMonitor = require('./domainMonitor');
const healthComponents = require('./healthComponents');
const slo = require('./slo');

/**
 * Resolve alerts whose target is no longer configured. SSL, probe and domain
 * alerts are keyed by host / probe / domain, and dependency alerts by
 * "health:<serviceId>:<component>" - a component name the poller only learns
 * at runtime, hence the prefix list.
 */
function cleanupOrphanedAlerts() {
  // A missing file is more likely a bad mount than a wish to drop everything.
  if (config.servicesFileMissing) return;
  db.resolveOrphanedAlerts(
    [
      ...config.services.map((s) => s.id),
      ...sslMonitor.targetIds(),
      ...probes.targetIds(),
      ...domainMonitor.targetIds(),
    ],
    healthComponents.alertPrefixes(config.services)
  );
}

function reload() {
  config.reload(); // throws before changing anything when a file is invalid
  poller.sync();
  healthComponents.sync();
  sslMonitor.sync();
  probes.sync();
  domainMonitor.sync();
  slo.clearCache();
  cleanupOrphanedAlerts();
  logger.info(`Configuration reloaded: ${config.services.length} service(s), ${config.probes.length} probe(s)`);
}

module.exports = { reload, cleanupOrphanedAlerts };
