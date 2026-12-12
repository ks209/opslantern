'use strict';

/**
 * Reads and writes services.json / probes.json for the Endpoints page.
 *
 * The files stay the source of truth and stay hand-editable: every change
 * re-reads the file first, keeps fields the UI does not know about, saves the
 * previous version as <file>.bak, and replaces the file in one rename. If the
 * result cannot be loaded, the previous version is put back.
 */

const fs = require('fs');
const path = require('path');
const config = require('./config');
const logger = require('./logger');
const { reload } = require('./reload');
const { ConfigError, buildService, buildProbe, relinkProbes } = require('./configEdit');

function readRaw(file) {
  if (!fs.existsSync(file)) return [];
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    throw new ConfigError(`${path.basename(file)} is not valid JSON (${err.message}). Fix it by hand first.`, 409);
  }
  if (!Array.isArray(raw)) throw new ConfigError(`${path.basename(file)} must contain a list. Fix it by hand first.`, 409);
  return raw;
}

/** False for the read-only mounts docker-compose.yml sets up. */
function isWritable(file) {
  try {
    fs.accessSync(path.dirname(file), fs.constants.W_OK);
    if (fs.existsSync(file)) fs.accessSync(file, fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

function writeAndReload(file, entries) {
  const name = path.basename(file);
  if (!isWritable(file)) {
    throw new ConfigError(`${name} is read-only here. Edit it on the server and restart.`, 409);
  }
  const existed = fs.existsSync(file);
  const tmp = `${file}.tmp`;
  try {
    if (existed) fs.copyFileSync(file, `${file}.bak`);
    fs.writeFileSync(tmp, `${JSON.stringify(entries, null, 2)}\n`);
    fs.renameSync(tmp, file);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw new ConfigError(`Could not write ${name}: ${err.message}`, 500);
  }
  try {
    reload();
  } catch (err) {
    logger.error(`Reload failed, restoring ${name}:`, err.message);
    if (existed) fs.copyFileSync(`${file}.bak`, file);
    else fs.rmSync(file, { force: true });
    reload();
    throw new ConfigError(`That change could not be loaded: ${err.message}`, 500);
  }
}

/* Each kind: its file, and how to pair raw entries with the ids in use. */
const KINDS = {
  services: {
    label: 'service',
    file: () => config.servicesFile,
    ids: (raw) => config.parseServices(raw).map((svc, index) => ({ id: svc.id, index })),
    build: (input, others, previous) => buildService(input, others, previous),
  },
  probes: {
    label: 'probe',
    file: () => config.probesFile,
    // Invalid probe entries are skipped, so the position has to be carried along.
    ids: (raw) => config.parseProbes(raw, config.services).map((p) => ({ id: p.id, index: p.index })),
    build: (input, others, previous) =>
      buildProbe(input, others, new Set(config.services.map((s) => s.id)), previous),
  },
};

function locate(kind, raw, id) {
  const found = kind.ids(raw).find((entry) => entry.id === id);
  if (!found) throw new ConfigError(`Unknown ${kind.label} "${id}"`, 404);
  return found.index;
}

/** Keep probes attached to a renamed service. The rename is already saved, so never fail it. */
function followRename(oldId, newId) {
  try {
    const probes = relinkProbes(readRaw(config.probesFile), oldId, newId);
    if (probes) writeAndReload(config.probesFile, probes);
  } catch (err) {
    logger.warn(`Probes linked to "${oldId}" were not moved to "${newId}": ${err.message}`);
  }
}

/** Create (id = null) or update one entry. Returns its id, which follows the name. */
function save(kindName, id, input) {
  const kind = KINDS[kindName];
  const raw = readRaw(kind.file());
  const index = id == null ? raw.length : locate(kind, raw, id);
  const others = raw.filter((entry, i) => i !== index && entry && typeof entry.name === 'string');
  const next = [...raw];
  next[index] = kind.build(input || {}, others, raw[index]);
  writeAndReload(kind.file(), next);
  const savedId = kind.ids(next).find((entry) => entry.index === index).id;
  if (kindName === 'services' && id != null && savedId !== id) followRename(id, savedId);
  return savedId;
}

function remove(kindName, id) {
  const kind = KINDS[kindName];
  const raw = readRaw(kind.file());
  const index = locate(kind, raw, id);
  writeAndReload(kind.file(), raw.filter((entry, i) => i !== index));
}

function describe() {
  return {
    services: config.services.map((s) => ({
      id: s.id, name: s.name, url: s.url, group: s.group, groupIsSet: s.groupIsSet,
      environment: s.environment === 'default' ? '' : s.environment,
    })),
    probes: config.probes.map((p) => ({
      id: p.id, name: p.name, url: p.url, method: p.method, expectStatus: p.expectStatus,
      expectBody: p.expectBody || '', service: p.service || '',
      hasHeaders: !!p.headers, // values may be secrets, so only say that they exist
    })),
    writable: { services: isWritable(config.servicesFile), probes: isWritable(config.probesFile) },
  };
}

module.exports = { save, remove, describe };
