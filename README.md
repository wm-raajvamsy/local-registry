# local-registry

A local npm caching proxy with registry-level version locking.

- Caches all downloaded packages locally via **Verdaccio** — no repeated downloads
- Saves the full resolved `package-lock.json` per project in a central vault — delete your lockfile and reinstall, you get the exact same versions
- **Global pins** let you lock any package (direct or transitive) to a specific version across all projects
- Works as a drop-in `npm` wrapper via the `lnpm` CLI

---

## How it works

```
First lnpm install in a project
  ├─ npm resolves versions, fetches tarballs from npmjs.org
  ├─ Verdaccio caches tarballs locally at http://localhost:4873
  ├─ package-lock.json saved to locks/<project-id>.lock.json
  └─ All resolved package versions recorded in pins.json

Subsequent lnpm install (lockfile present)
  ├─ Any manually-locked pins that differ from the lockfile are applied first
  └─ npm installs from local Verdaccio cache (no internet needed)

lnpm install after deleting package-lock.json
  ├─ Lockfile restored from locks/<project-id>.lock.json
  └─ Same versions guaranteed — no version drift
```

---

## Setup

### Requirements

- Node.js ≥ 18
- npm ≥ 8.3 (for `overrides` support)

### One-time install

```bash
cd /path/to/local-registry
./setup.sh
```

This will:
1. Install Verdaccio (`npm install`)
2. Link `lnpm` as a global command (`npm link`)
3. Install and start a launchd service so Verdaccio auto-starts at login

Verdaccio runs at **http://localhost:4873**.

### Manual start (without launchd)

```bash
npm start --prefix /path/to/local-registry
```

### Re-setup on a new machine

Copy this directory to the new machine and run `./setup.sh` again. Your `pins.json` and `locks/` vault travel with it.

---

## Usage

`lnpm` is a drop-in wrapper for `npm`. All commands not listed below pass through to npm unchanged.

### Install dependencies

```bash
lnpm install
```

What happens:
1. If `package-lock.json` is missing locally, restores it from the vault
2. Applies any locked pins that differ from the lockfile
3. Runs `npm install` pointing at the local registry
4. Saves all resolved versions to `pins.json`
5. Saves the lockfile to the vault

### Add a package

```bash
lnpm install express
lnpm install typescript --save-dev
```

Same as `npm install` — also updates the vault and pins after success.

### Reinstall after deleting lockfile

```bash
rm package-lock.json
lnpm install
# [lnpm] Restoring lockfile  [my-app-a1b2c3d4]
# installs exact same versions as before
```

### Pass-through to npm

```bash
lnpm run build
lnpm test
lnpm publish
lnpm --version
```

Any command not in the install family is forwarded to `npm` as-is.

---

## Version pinning

Pins let you lock any package to a specific version across all projects. They live in `pins.json` in this directory.

There are two kinds of pin entries:

| Kind | How set | Behaviour |
|---|---|---|
| `locked: true` | `lnpm set` | Never overwritten by auto-record; always enforced on install |
| `locked: false` | auto-recorded after install | Updated freely by each install |

### Set a pin (direct dependency)

```bash
lnpm set axios@1.7.0
# [lnpm] Pin updated: axios  1.18.0 → 1.7.0
# [lnpm] Run "lnpm install" in any project to apply.
```

Just updates `pins.json`. No network call, no install. The change is picked up the next time you run `lnpm install` in any project.

On next install, lnpm detects `axios` is at a different version in the lockfile and runs `npm install axios@1.7.0 --save-exact` before the main install.

### Set a pin (transitive / sub-dependency)

```bash
lnpm set gopd@1.0.1
```

Same command — lnpm detects at install time whether the package is a direct dep or transitive dep and handles it differently:

- **Direct dep** → `npm install gopd@1.0.1 --save-exact` (updates `dependencies` in `package.json`)
- **Transitive dep** → injects into `package.json` `overrides` field (npm's native mechanism; does **not** add it to `dependencies`)

Your `package.json` after pinning a transitive dep:

```json
{
  "dependencies": {
    "axios": "1.18.0"
  },
  "overrides": {
    "gopd": "1.0.1"        ← managed by lnpm, not a direct dep
  }
}
```

### Apply a pin

```bash
lnpm install
# [lnpm] Applying 1 locked pin(s):
#   gopd  1.2.0 → 1.0.1  (transitive)
```

### List manual pins

```bash
lnpm pins
# [lnpm] Manual pins:
#   axios  →  1.7.0
#   gopd   →  1.0.1
```

### List all recorded versions (full snapshot)

```bash
lnpm pins --all
#   agent-base   6.0.2
#   asynckit     0.4.0
#   axios        1.7.0  [manual]
#   ...
#   29 total: 2 manual · 27 auto-recorded
```

### Remove a pin

```bash
lnpm unset axios
# [lnpm] Pin removed: axios
```

For transitive pins, also removes the entry from `package.json` overrides.

---

## Directory structure

```
local-registry/
  lnpm.js                              CLI wrapper — the main tool
  config.yaml                          Verdaccio configuration
  package.json                         verdaccio dependency + npm start script
  setup.sh                             One-time setup script
  com.local-registry.verdaccio.plist   launchd service template

  cache/
    pins.json                          Global version snapshot + manual overrides
    locks/                             Per-project lockfile vault
      <project-name>-<hash>.lock.json
    storage/                           Verdaccio tarball cache
```

### Project ID

Each project is identified by a hash of its absolute path, prefixed with the package name:

```
my-app-a1b2c3d4
^^^^^^^          package name from package.json
        ^^^^^^^^ sha1 of the project's absolute path (first 8 chars)
```

This means two projects with the same name in different directories are treated separately.

---

## Scenarios

### Scenario 1 — Offline install after first setup

```bash
# First install (internet required)
cd my-project
lnpm install
# downloads + caches everything in Verdaccio storage

# Later — no internet
lnpm install        # served entirely from local cache
```

### Scenario 2 — Deleted lockfile, same versions

```bash
lnpm install               # initial install, lockfile saved to vault
rm package-lock.json       # accidentally or intentionally deleted
lnpm install               # lockfile restored from vault, exact same versions
```

### Scenario 3 — Pin a package for all projects

```bash
# Downgrade axios everywhere due to a bug in a newer version
lnpm set axios@1.7.0

# In project A
cd ~/projects/app-a
lnpm install
# [lnpm] Applying 1 locked pin(s):
#   axios  1.18.0 → 1.7.0

# In project B
cd ~/projects/app-b
lnpm install
# [lnpm] Applying 1 locked pin(s):
#   axios  1.18.0 → 1.7.0
```

### Scenario 4 — Pin a transitive dependency

```bash
# A sub-dependency of something you use introduced a regression
lnpm set gopd@1.0.1        # no install triggered

cd ~/projects/my-app
lnpm install
# [lnpm] Applying 1 locked pin(s):
#   gopd  1.2.0 → 1.0.1  (transitive)
# gopd added to package.json `overrides`, NOT to `dependencies`
```

### Scenario 5 — Upgrade a pinned package

```bash
lnpm pins
#   axios  →  1.7.0

lnpm set axios@1.18.0
# [lnpm] Pin updated: axios  1.7.0 → 1.18.0
# [lnpm] Run "lnpm install" in any project to apply.

lnpm install
# [lnpm] Applying 1 locked pin(s):
#   axios  1.7.0 → 1.18.0
```

### Scenario 6 — Remove a pin and go back to npm resolution

```bash
lnpm unset axios
lnpm install               # npm resolves axios freely per package.json semver range
```

---

## Configuration

### Use a different registry URL

```bash
LNPM_REGISTRY=http://192.168.1.10:4873 lnpm install
```

Or set permanently in your shell profile:

```bash
export LNPM_REGISTRY=http://192.168.1.10:4873
```

### Point a project at the local registry without lnpm

Add to `.npmrc` in the project root:

```
registry=http://localhost:4873
```

This makes plain `npm install` also fetch from the local cache (but without lockfile vault or pin enforcement).

### Verdaccio config

Edit [`config.yaml`](config.yaml) to change:
- `storage` path for cached tarballs
- `listen` address/port (default `localhost:4873`)
- `uplinks.npmjs.maxage` — how often to re-check upstream for new versions

Restart Verdaccio after changes:
```bash
launchctl unload ~/Library/LaunchAgents/com.local-registry.verdaccio.plist
launchctl load   ~/Library/LaunchAgents/com.local-registry.verdaccio.plist
```

---

## Caveats

- `lnpm set` only updates `pins.json`. It does **not** install or download the package — the tarball is fetched on the next `lnpm install` that triggers the pin.
- If Verdaccio is not running, `lnpm` warns and falls back to the public npm registry. Lockfile vault and pins still work normally.
- Pins are global across all projects on this machine. If two projects genuinely need different versions of the same package, use `lnpm unset` and manage that package via each project's `package.json` directly.
- The `overrides` field written to `package.json` for transitive pins is permanent — it ensures future plain `npm install` calls also respect the pin. Remove with `lnpm unset <pkg>`.
