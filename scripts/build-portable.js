'use strict';

/**
 * npm run build:portable [-- <target>...]   -> dist/
 *
 * One file per platform that runs OpsLantern with no Node.js installed: a short
 * script with a .tar.gz appended, holding Node and the app. The first run
 * unpacks it to the user's cache folder. With no target, builds all of them.
 *
 * Any platform can build for every other one. Node comes from nodejs.org and is
 * checked against its published SHA-256; the better-sqlite3 binary comes from
 * the project's GitHub releases, the same file `npm install` would fetch. Both
 * match the Node version running this script.
 */

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const NODE_DIST = `https://nodejs.org/dist/${process.version}`;

/** addon: better-sqlite3's name for the platform. uname: what the script checks for. */
const TARGETS = {
  'win-x64': { out: 'OpsLantern-windows.cmd', addon: 'win32-x64' },
  'mac-arm64': { out: 'OpsLantern-mac-apple-silicon.command', dist: 'darwin-arm64', addon: 'darwin-arm64', uname: 'Darwin arm64' },
  'mac-x64': { out: 'OpsLantern-mac-intel.command', dist: 'darwin-x64', addon: 'darwin-x64', uname: 'Darwin x86_64' },
  'linux-x64': { out: 'OpsLantern-linux-x64.sh', dist: 'linux-x64', addon: 'linux-x64', uname: 'Linux x86_64' },
  'linux-arm64': { out: 'OpsLantern-linux-arm64.sh', dist: 'linux-arm64', addon: 'linux-arm64', uname: 'Linux aarch64' },
};

/**
 * Everything that ships. A list of what to include, never what to leave out,
 * so services.json, probes.json, .env and data/ cannot slip in.
 */
const INCLUDE = [
  'package.json', 'server.js', 'alert-rules.json', 'services.example.json',
  'probes.example.json', '.env.example', 'README.md', 'LICENSE', 'docs', 'src', 'public', 'scripts', 'node_modules',
];

/**
 * better-sqlite3's C sources and this machine's binary (the target's own is added
 * later), and npm's .bin folder: symlinks on Linux and macOS, which Windows cannot unpack.
 */
const SKIP = /[\\/](better-sqlite3[\\/](deps|src|build)|node_modules[\\/]\.bin)([\\/]|$)/;

const OFFSET_DIGITS = 8;

const fixed = (offset) => String(offset).padStart(OFFSET_DIGITS, '0');
/** For sh: padded with spaces after it, because macOS tail reads a leading zero as octal. */
const fixedForShell = (offset) => String(offset).padEnd(OFFSET_DIGITS);

function windowsHeader(id, offset) {
  const unpack = [
    "$ErrorActionPreference='Stop'",
    '$app=$env:OPS_APP',
    '$tmp=$app+\'.\'+$PID',
    'New-Item -ItemType Directory -Force $tmp | Out-Null',
    '$in=[IO.File]::OpenRead($env:OPS_SELF)',
    `$null=$in.Seek(${fixed(offset)},'Begin')`,
    "$out=[IO.File]::Create($tmp+'.tgz')",
    '$in.CopyTo($out)',
    '$out.Close()',
    '$in.Close()',
    "& ($env:SystemRoot+'\\System32\\tar.exe') -xzf ($tmp+'.tgz') -C $tmp",
    "if($LASTEXITCODE){throw 'unpacking failed'}",
    "Remove-Item ($tmp+'.tgz')",
    'if(Test-Path $app){Remove-Item -Recurse -Force $app}',
    'Move-Item $tmp $app',
  ].join('; ');
  return [
    '@echo off',
    'setlocal DisableDelayedExpansion',
    'title OpsLantern',
    'set "OPS_SELF=%~f0"',
    'set "OPSLANTERN_HOME=%~dp0"',
    `set "OPS_APP=%LOCALAPPDATA%\\OpsLantern\\${id}"`,
    'if exist "%OPS_APP%\\app\\scripts\\portable.js" goto run',
    'echo Unpacking OpsLantern. This happens only once...',
    `"%SystemRoot%\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -NoProfile -Command "${unpack}"`,
    'if errorlevel 1 goto failed',
    ':run',
    '"%OPS_APP%\\node.exe" "%OPS_APP%\\app\\scripts\\portable.js" %*',
    'set "OPS_CODE=%errorlevel%"',
    'rem Keep a double-clicked window open long enough to read the error.',
    'if not "%OPS_CODE%"=="0" if "%~1"=="" pause',
    'exit /b %OPS_CODE%',
    ':failed',
    'echo Could not unpack OpsLantern to "%OPS_APP%".',
    'if "%~1"=="" pause',
    'exit /b 1',
    '',
  ].join('\r\n');
}

/** POSIX sh for macOS and Linux. Plain sh, because minimal servers have no bash. */
function unixHeader(id, offset, uname) {
  return `#!/bin/sh
# OpsLantern: Node.js and the app are attached below this script.
here=$(cd "$(dirname "$0")" && pwd) || exit 1
self="$here/$(basename "$0")"
if [ "$(uname -s) $(uname -m)" != "${uname}" ]; then
  echo "This file is for ${uname}, but this machine is $(uname -s) $(uname -m)." >&2
  exit 1
fi
if [ "$(uname -s)" = Darwin ]; then cache="$HOME/Library/Caches/OpsLantern"; else cache="\${XDG_CACHE_HOME:-$HOME/.cache}/opslantern"; fi
app="$cache/${id}"
if [ ! -f "$app/app/scripts/portable.js" ]; then
  echo "Unpacking OpsLantern. This happens only once..."
  tmp="$app.$$"
  mkdir -p "$tmp" && tail -c +${fixedForShell(offset + 1)} "$self" | tar -xzf - -C "$tmp" && chmod +x "$tmp/node" \\
    && rm -rf "$app" && mv "$tmp" "$app" || { rm -rf "$tmp"; echo "Could not unpack to $app" >&2; exit 1; }
fi
OPSLANTERN_HOME="$here" exec "$app/node" "$app/app/scripts/portable.js" "$@"
exit 1
`;
}

/* --- downloads, kept in dist/.cache ------------------------------------------- */

async function download(url, name) {
  const file = path.join(ROOT, 'dist', '.cache', name);
  if (fs.existsSync(file)) return file;
  console.log(`  downloading ${url}`);
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(`${file}.part`, Buffer.from(await res.arrayBuffer()));
  fs.renameSync(`${file}.part`, file);
  return file;
}

async function downloadNode(target) {
  const remote = target.dist ? `node-${process.version}-${target.dist}.tar.gz` : 'win-x64/node.exe';
  const sums = fs.readFileSync(await download(`${NODE_DIST}/SHASUMS256.txt`, `${process.version}-SHASUMS256.txt`), 'utf8');
  const expected = (sums.split('\n').find((line) => line.endsWith(`  ${remote}`)) || '').split(' ')[0];
  const file = await download(`${NODE_DIST}/${remote}`, `${process.version}-${path.basename(remote)}`);
  const actual = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  if (!expected || actual !== expected) {
    fs.rmSync(file);
    throw new Error(`Checksum mismatch for ${remote}`);
  }
  return file;
}

/* --- building ------------------------------------------------------------------ */

// On Windows, "tar" in a Git Bash PATH is GNU tar, which reads C: as a host name.
const TAR = process.platform === 'win32' ? path.join(process.env.SystemRoot, 'System32', 'tar.exe') : 'tar';
const tar = (...args) => execFileSync(TAR, args, { stdio: ['ignore', 'inherit', 'inherit'] });

async function build(name) {
  const target = TARGETS[name];
  const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'opslantern-build-'));
  try {
    const content = path.join(stage, 'content');
    const modules = path.join(content, 'app', 'node_modules');
    for (const entry of INCLUDE) {
      fs.cpSync(path.join(ROOT, entry), path.join(content, 'app', entry), {
        recursive: true, filter: (src) => !SKIP.test(src),
      });
    }

    const node = await downloadNode(target);
    const nodeName = target.dist ? 'node' : 'node.exe';
    if (target.dist) {
      const top = `node-${process.version}-${target.dist}`;
      tar('-xzf', node, '-C', stage, `${top}/bin/node`);
      fs.renameSync(path.join(stage, top, 'bin', 'node'), path.join(content, nodeName));
    } else {
      fs.copyFileSync(node, path.join(content, nodeName));
    }
    fs.copyFileSync(
      await download(`https://raw.githubusercontent.com/nodejs/node/${process.version}/LICENSE`, `${process.version}-LICENSE`),
      path.join(content, 'NODE_LICENSE')
    );

    const { version } = JSON.parse(fs.readFileSync(path.join(ROOT, 'node_modules', 'better-sqlite3', 'package.json'), 'utf8'));
    const addon = `better-sqlite3-v${version}-node-v${process.versions.modules}-${target.addon}.tar.gz`;
    tar('-xzf', await download(`https://github.com/WiseLibs/better-sqlite3/releases/download/v${version}/${addon}`, addon),
      '-C', path.join(modules, 'better-sqlite3'), 'build/Release/better_sqlite3.node');

    const archive = path.join(stage, 'payload.tgz');
    tar('-czf', archive, '-C', content, nodeName, 'NODE_LICENSE', 'app');
    const payload = fs.readFileSync(archive);
    const id = crypto.createHash('sha256').update(payload).digest('hex').slice(0, 12);
    const header = (offset) => (target.uname ? unixHeader(id, offset, target.uname) : windowsHeader(id, offset));
    const out = path.join(ROOT, 'dist', target.out);
    // The offset is padded to a fixed width, so writing it does not move it.
    fs.writeFileSync(out, Buffer.concat([Buffer.from(header(Buffer.byteLength(header(0)))), payload]), { mode: 0o755 });
    console.log(`${out}  ${(fs.statSync(out).size / 1e6).toFixed(0)} MB`);
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
}

async function main() {
  const names = process.argv.slice(2);
  const unknown = names.filter((name) => !Object.hasOwn(TARGETS, name));
  if (unknown.length) throw new Error(`Unknown target ${unknown.join(', ')}. Use: ${Object.keys(TARGETS).join(', ')}`);
  fs.mkdirSync(path.join(ROOT, 'dist'), { recursive: true });
  for (const name of names.length ? names : Object.keys(TARGETS)) await build(name);
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}

module.exports = { INCLUDE, SKIP, windowsHeader, unixHeader };
