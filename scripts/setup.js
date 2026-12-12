'use strict';

/**
 * First-run setup: asks for a password and writes a minimal .env.
 * Used by `npm run setup` and by the single-file builds. Never overwrites.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const readline = require('readline/promises');
const bcrypt = require('bcryptjs');

const MIN_LENGTH = 8;

function envText(passwordHash) {
  return [
    '# Written by the OpsLantern setup. Every other setting is optional:',
    '# see .env.example or docs/configuration.md.',
    'PORT=3000',
    `SESSION_SECRET=${crypto.randomBytes(32).toString('hex')}`,
    'ADMIN_USER=admin',
    `ADMIN_PASSWORD_HASH=${passwordHash}`,
    '',
  ].join('\n');
}

/** @returns {Promise<boolean>} false when there was already an .env */
async function setup(dir) {
  const file = path.join(dir, '.env');
  if (fs.existsSync(file)) {
    console.log(`${file} already exists, so nothing was changed.`);
    return false;
  }
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    let password = '';
    while (password.length < MIN_LENGTH) {
      password = (await rl.question(`Choose a password for the dashboard (at least ${MIN_LENGTH} characters, shown as you type): `)).trim();
    }
    fs.writeFileSync(file, envText(bcrypt.hashSync(password, 12)), { flag: 'wx', mode: 0o600 });
  } finally {
    rl.close();
  }
  console.log(`\nSaved ${file}. Sign in as "admin" with that password.`);
  return true;
}

if (require.main === module) {
  setup(path.join(__dirname, '..')).catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}

module.exports = { setup, envText };
