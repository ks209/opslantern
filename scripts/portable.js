'use strict';

/**
 * Entry point inside the single-file build (see scripts/build-portable.js).
 *
 *   OpsLantern.cmd                        live if set up in this folder, else asks: demo or set up
 *   OpsLantern.cmd demo                   always the demo
 *   OpsLantern.cmd start                  always live
 *   OpsLantern.cmd setup                  choose a password, write .env
 *   OpsLantern.cmd hash-password "..."    generate ADMIN_PASSWORD_HASH
 *   OpsLantern.cmd check                  verify the unpacked runtime, without starting anything
 *
 * The app itself is unpacked to a cache folder, so in live mode the config and
 * the database are resolved next to the downloaded file instead. (Examples use
 * the Windows name; the Mac and Linux files take the same arguments.)
 */

const fs = require('fs');
const path = require('path');

const home = path.resolve(process.env.OPSLANTERN_HOME || process.cwd());
const isSetUp = ['services.json', '.env'].some((name) => fs.existsSync(path.join(home, name)));
const command = process.argv[2] || (isSetUp ? 'start' : 'welcome');

async function welcome() {
  if (!process.stdin.isTTY) return demo();
  const rl = require('readline/promises').createInterface({ input: process.stdin, output: process.stdout });
  console.log('\nWelcome to OpsLantern.\n\n  1  Look around with demo data\n  2  Monitor my own services\n');
  let answer = '';
  while (answer !== '1' && answer !== '2') answer = (await rl.question('Type 1 or 2: ')).trim();
  rl.close();
  if (answer === '1') return demo();
  await setup();
  console.log('Add your services on the Endpoints page.\n');
  return start();
}

const setup = () => require('./setup.js').setup(home);

function start() {
  require('dotenv').config({ path: path.join(home, '.env') });
  const defaults = { SERVICES_FILE: 'services.json', PROBES_FILE: 'probes.json', DB_FILE: 'data/dashboard.db' };
  for (const [key, fallback] of Object.entries(defaults)) {
    process.env[key] = path.resolve(home, process.env[key] || fallback);
  }
  process.chdir(home);
  console.log(`OpsLantern: http://localhost:${process.env.PORT || 3000}  (files in ${home})`);
  require('../server.js');
}

function demo() {
  return require('./demo.js').main();
}

function check() {
  const Database = require('better-sqlite3');
  const db = new Database(':memory:');
  const { version } = db.prepare('SELECT sqlite_version() AS version').get();
  db.close();
  for (const name of ['express', 'express-session', 'bcryptjs', 'dotenv']) require(name);
  fs.accessSync(path.join(__dirname, '..', 'node_modules', 'chart.js', 'dist', 'chart.umd.js'));
  console.log(`OK: Node ${process.version}, SQLite ${version}, config folder ${home}`);
}

const commands = { welcome, start, demo, setup, check, 'hash-password': () => require('./hash-password.js') };
if (!Object.hasOwn(commands, command)) {
  console.error(`Unknown command "${command}". Use: ${Object.keys(commands).filter((name) => name !== 'welcome').join(', ')}`);
  process.exit(1);
}
// hash-password.js reads its argument from argv[2], as it does under npm.
if (process.argv[2]) process.argv.splice(2, 1);
Promise.resolve(commands[command]()).catch((err) => {
  console.error(err.message);
  process.exit(1);
});
