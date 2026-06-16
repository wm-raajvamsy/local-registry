#!/usr/bin/env node

'use strict';

const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const http = require('http');

const REGISTRY_DIR = path.resolve(__dirname);
const LOCKS_DIR    = path.join(REGISTRY_DIR, 'cache', 'locks');
const PINS_FILE    = path.join(REGISTRY_DIR, 'cache', 'pins.json');
const REGISTRY_URL = process.env.LNPM_REGISTRY || 'http://localhost:4873';

const DEP_COMMANDS = new Set([
  'install', 'i', 'ci',
  'add',
  'uninstall', 'remove', 'rm', 'r', 'un',
  'update', 'up', 'upgrade',
]);

// ── helpers ───────────────────────────────────────────────────────────────────

function ensureDir(d) {
  if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true });
}
ensureDir(LOCKS_DIR);

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch { return fallback; }
}

function writeJson(file, data) {
  fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n');
}

// pins.json shape:
//   { "<pkg>": { "version": "1.2.3", "locked": false } }
//
// locked: true  → set by `lnpm set`; auto-record will never overwrite it
// locked: false → auto-recorded from lockfile; can be updated by any install

function readPins() { return readJson(PINS_FILE, {}); }
function writePins(p) { writeJson(PINS_FILE, p); }

// ── project id ────────────────────────────────────────────────────────────────

function getProjectId() {
  const cwd = process.cwd();
  let prefix = '';
  try {
    const pkg = readJson(path.join(cwd, 'package.json'), {});
    if (pkg.name) prefix = pkg.name.replace(/[@/]/g, '-').replace(/[^a-zA-Z0-9-_]/g, '').replace(/^-+/, '') + '-';
  } catch {}
  return prefix + crypto.createHash('sha1').update(cwd).digest('hex').slice(0, 8);
}

// ── registry health ───────────────────────────────────────────────────────────

function checkRegistry(url) {
  return new Promise(resolve => {
    const req = http.get(url, res => { res.resume(); resolve(res.statusCode < 500); });
    req.on('error', () => resolve(false));
    req.setTimeout(2000, () => { req.destroy(); resolve(false); });
  });
}

// ── npm runner ────────────────────────────────────────────────────────────────

function runNpm(args) {
  const r = spawnSync('npm', args, { stdio: 'inherit', shell: false });
  return r.status ?? 1;
}

// ── pin sync ──────────────────────────────────────────────────────────────────

// After a successful install, read the full resolved package list from
// package-lock.json and update every non-locked pin entry. New packages
// are added as locked:false. Locked entries are never touched.
function syncPinsFromLockfile(lockPath) {
  const lock = readJson(lockPath, {});
  const pkgs = lock.packages || {};
  const pins  = readPins();
  let changed = false;

  for (const [key, meta] of Object.entries(pkgs)) {
    if (!key || key === '' || !meta.version) continue; // skip root
    const name = key.replace(/^node_modules\//, '');
    if (pins[name]?.locked) continue;                 // respect manual overrides
    if (pins[name]?.version !== meta.version) {
      pins[name] = { version: meta.version, locked: false };
      changed = true;
    }
  }

  if (changed) writePins(pins);
}

// Returns locked pins whose version differs from what the lockfile has.
// Each entry is tagged direct:true if the package is in package.json deps.
function lockedPinMismatches(lockPath, pkgJsonPath) {
  const lock    = readJson(lockPath, {});
  const pkgs    = lock.packages || {};
  const pins    = readPins();
  const pkgJson = readJson(pkgJsonPath, {});
  const direct  = new Set([
    ...Object.keys(pkgJson.dependencies        || {}),
    ...Object.keys(pkgJson.devDependencies     || {}),
    ...Object.keys(pkgJson.optionalDependencies|| {}),
  ]);
  const diffs = [];

  for (const [name, entry] of Object.entries(pins)) {
    if (!entry.locked) continue;
    const current = pkgs[`node_modules/${name}`]?.version;
    if (current && current !== entry.version) {
      diffs.push({ name, pinned: entry.version, current, direct: direct.has(name) });
    }
  }
  return diffs;
}

// Inject overrides into package.json for transitive pin mismatches.
// Returns the original overrides so we can restore them after install.
function injectOverrides(pkgJsonPath, entries) {
  const pkg = readJson(pkgJsonPath, {});
  const original = pkg.overrides ? JSON.parse(JSON.stringify(pkg.overrides)) : null;
  pkg.overrides = pkg.overrides || {};
  for (const { name, pinned } of entries) pkg.overrides[name] = pinned;
  writeJson(pkgJsonPath, pkg);
  return original;
}

// Restore overrides field to its pre-inject state.
function restoreOverrides(pkgJsonPath, original) {
  const pkg = readJson(pkgJsonPath, {});
  if (original === null) delete pkg.overrides;
  else pkg.overrides = original;
  writeJson(pkgJsonPath, pkg);
}

// ── commands ──────────────────────────────────────────────────────────────────

function cmdSet(spec) {
  const m = spec?.match(/^(@?[^@]+)@(.+)$/);
  if (!m) { console.error('[lnpm] Usage: lnpm set <package>@<version>'); process.exit(1); }
  const [, name, version] = m;

  const pins = readPins();
  const prev = pins[name]?.version;
  pins[name] = { version, locked: true };
  writePins(pins);

  if (prev && prev !== version) console.log(`[lnpm] Pin updated: ${name}  ${prev} → ${version}`);
  else                          console.log(`[lnpm] Pin set: ${name}@${version}`);
  console.log(`[lnpm] Run "lnpm install" in any project to apply.`);
}

function cmdUnset(name) {
  if (!name) { console.error('[lnpm] Usage: lnpm unset <package>'); process.exit(1); }
  const pins = readPins();
  if (!pins[name]) { console.log(`[lnpm] No pin for "${name}"`); return; }
  delete pins[name];
  writePins(pins);

  // Also remove from this project's package.json overrides if present
  const pkgJsonPath = path.join(process.cwd(), 'package.json');
  const pkg = readJson(pkgJsonPath, {});
  if (pkg.overrides?.[name]) {
    delete pkg.overrides[name];
    if (Object.keys(pkg.overrides).length === 0) delete pkg.overrides;
    writeJson(pkgJsonPath, pkg);
    console.log(`[lnpm] Removed override from package.json`);
  }

  console.log(`[lnpm] Pin removed: ${name}`);
}

function cmdPins(filter) {
  const pins   = readPins();
  const all    = Object.entries(pins);
  const locked = all.filter(([, v]) => v.locked);
  const auto   = all.filter(([, v]) => !v.locked);

  if (filter === '--all') {
    if (all.length === 0) { console.log('[lnpm] No pins recorded yet.'); return; }
    const maxLen = Math.max(...all.map(([k]) => k.length));
    for (const [k, v] of all.sort(([a],[b]) => a.localeCompare(b))) {
      const tag = v.locked ? ' [manual]' : '';
      console.log(`  ${k.padEnd(maxLen)}  ${v.version}${tag}`);
    }
    console.log(`\n  ${locked.length} manual  ·  ${auto.length} auto-recorded`);
    return;
  }

  if (locked.length === 0) {
    console.log('[lnpm] No manual pins set.  (run "lnpm pins --all" to see auto-recorded versions)');
    return;
  }
  const maxLen = Math.max(...locked.map(([k]) => k.length));
  console.log('[lnpm] Manual pins:');
  for (const [k, v] of locked.sort(([a],[b]) => a.localeCompare(b))) {
    console.log(`  ${k.padEnd(maxLen)}  →  ${v.version}`);
  }
}

// ── install flow ──────────────────────────────────────────────────────────────

async function runInstall(args) {
  const command     = args[0];
  const projectId   = getProjectId();
  const savedLock   = path.join(LOCKS_DIR, `${projectId}.lock.json`);
  const localLock   = path.join(process.cwd(), 'package-lock.json');

  const alive = await checkRegistry(REGISTRY_URL);
  if (!alive) {
    console.warn(`\n[lnpm] Registry not reachable at ${REGISTRY_URL}`);
    console.warn(`[lnpm] Start it: npm start --prefix "${REGISTRY_DIR}"\n`);
  }
  const regArgs = alive ? ['--registry', REGISTRY_URL] : [];

  // 1. Restore saved lockfile if local one is absent
  if (command !== 'ci' && !fs.existsSync(localLock) && fs.existsSync(savedLock)) {
    console.log(`[lnpm] Restoring lockfile  [${projectId}]`);
    fs.copyFileSync(savedLock, localLock);
  }

  // 2. Apply any manually-locked pins that differ from the current lockfile
  const pkgJsonPath = path.join(process.cwd(), 'package.json');
  if (fs.existsSync(localLock)) {
    const diffs = lockedPinMismatches(localLock, pkgJsonPath);
    if (diffs.length > 0) {
      console.log(`[lnpm] Applying ${diffs.length} locked pin(s):`);
      for (const d of diffs) console.log(`  ${d.name}  ${d.current} → ${d.pinned}  ${d.direct ? '' : '(transitive)'}`);

      const directDiffs    = diffs.filter(d => d.direct);
      const transitiveDiffs = diffs.filter(d => !d.direct);

      // Transitive deps: inject into package.json overrides (npm's native mechanism)
      let savedOverrides = null;
      if (transitiveDiffs.length > 0) {
        savedOverrides = injectOverrides(pkgJsonPath, transitiveDiffs);
      }

      // Direct deps: re-install at exact pinned version
      if (directDiffs.length > 0) {
        const specs = directDiffs.map(d => `${d.name}@${d.pinned}`);
        const rc = runNpm(['install', ...specs, '--save-exact', ...regArgs]);
        if (rc !== 0) {
          if (savedOverrides !== null) restoreOverrides(pkgJsonPath, savedOverrides);
          console.error('[lnpm] Failed to apply direct dep pins');
          process.exit(rc);
        }
      }
    }
  }

  // 3. Run the requested npm command (overrides in package.json will enforce transitive pins)
  const exitCode = runNpm([...args, ...regArgs]);

  // 4. On success: snapshot ALL resolved versions into pins, save lockfile to vault
  if (exitCode === 0 && fs.existsSync(localLock)) {
    syncPinsFromLockfile(localLock);
    fs.copyFileSync(localLock, savedLock);
    const total = Object.keys(readPins()).length;
    console.log(`[lnpm] Pins updated (${total} packages)  ·  lockfile saved  [${projectId}]`);
  }

  process.exit(exitCode);
}

// ── entry ─────────────────────────────────────────────────────────────────────

async function main() {
  const args    = process.argv.slice(2);
  const command = args[0];

  if (command === 'set')   { cmdSet(args[1]);        return; }
  if (command === 'unset') { cmdUnset(args[1]);      return; }
  if (command === 'pins')  { cmdPins(args[1]);       return; }

  if (!command || !DEP_COMMANDS.has(command)) {
    process.exit(runNpm(args));
    return;
  }

  await runInstall(args);
}

main().catch(err => {
  console.error('[lnpm] Fatal:', err.message);
  process.exit(1);
});
