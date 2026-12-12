'use strict';

/**
 * Generate a bcrypt hash for the dashboard login password.
 *
 * Usage:
 *   npm run hash-password -- "myStrongPassword"
 *   node scripts/hash-password.js "myStrongPassword"
 *   echo "myStrongPassword" | node scripts/hash-password.js
 *
 * Put the printed hash into .env as ADMIN_PASSWORD_HASH.
 */

const bcrypt = require('bcryptjs');

function printHash(password) {
  if (!password || password.length < 4) {
    console.error('Password must be at least 4 characters.');
    process.exit(1);
  }
  const hash = bcrypt.hashSync(password, 12);
  console.log('\nAdd this line to your .env file:\n');
  console.log(`ADMIN_PASSWORD_HASH=${hash}\n`);
}

const argPassword = process.argv[2];
if (argPassword) {
  printHash(argPassword);
} else {
  // Read one line from stdin (supports piping the password in).
  let input = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => (input += chunk));
  process.stdin.on('end', () => printHash(input.trim()));
  if (process.stdin.isTTY) {
    console.error('Usage: npm run hash-password -- "yourPassword"');
    process.exit(1);
  }
}
