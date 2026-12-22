# Distribution: self-contained bundles

SpannerCG ships a **vendored Node runtime** alongside the app. Because Node 22.16+
has a built-in real SQLite (`node:sqlite`, with WAL + FTS5), bundling Node means:

- **No native build** — `better-sqlite3` is gone, so there are zero native addons
  to compile or rebuild.
- **No wasm fallback** — and therefore no more `database is locked` (issue #238).
- **No Node-version dependence** — the app always runs on the bundled Node,
  whatever the user has (or doesn't have) installed.

## What's in a bundle

Built by [`scripts/build-bundle.sh`](scripts/build-bundle.sh) — one archive per
platform, identical recipe (only the Node download differs):

```
spannercg-<target>/
  node | node.exe          # official Node runtime for <target>
  lib/
    dist/                  # compiled app (+ tree-sitter .wasm grammars, schema.sql)
    node_modules/          # production deps only (pure JS / wasm — portable)
  bin/
    spannercg | spannercg.cmd   # launcher → runs the bundled Node with the app
```

`@google-cloud/spanner` is an **optional** dependency. The bundle includes it when
npm can install it; if it cannot, the build prints `warning: @google-cloud/spanner
not installed; this bundle runs the sqlite profile only` on stderr and the bundle
still works for the sqlite profile (local files, no Google Cloud). Real `npm ci`
errors are never hidden: only npm's stdout is discarded.

Targets: `darwin-arm64`, `darwin-x64`, `linux-x64`, `linux-arm64`, `win32-x64`,
`win32-arm64`. Unix targets produce `.tar.gz` (shell launcher); Windows produces
`.zip` (`node.exe` + a `.cmd` launcher).

```bash
scripts/build-bundle.sh linux-x64            # -> release/spannercg-linux-x64.tar.gz
scripts/build-bundle.sh win32-x64            # -> release/spannercg-win32-x64.zip
```

The Node version defaults to `v24.16.0`; pass another as the second argument
(`scripts/build-bundle.sh linux-x64 v24.16.0`) to pin a build.

Because dropping better-sqlite3 left **zero native addons**, building a bundle is
pure file-packaging — **any** target builds on **any** OS. Cross-compilation isn't a concern; only *run-testing* a
bundle needs the target platform (or emulation, e.g. `docker run --platform
linux/amd64`).

## Install channels

This fork is **not published** to npm or GitHub Releases. Build a bundle
yourself with `scripts/build-bundle.sh` (above) and unpack the archive anywhere;
`bin/spannercg` runs the bundled Node. The usual way to use the fork is the
clone install in the [README](README.md#install-the-cli-platform-team-and-other-coding-agents).

The one-line installers (`install.sh`, `install.ps1`), the npm shim
(`scripts/npm-shim.js`) and a release workflow (`release.yml`) that an earlier
version of this page described are **not in this repository**.
[`.github/workflows/npm-publish.yml`](.github/workflows/npm-publish.yml) only
runs on `cloudspannerecosystem/spannercg`, never on this fork.

Still TODO:
- **Release channels for the fork** — publishing the archives (GitHub Releases) and
  a Homebrew / Scoop tap pointing at them.
- **Code signing** — the main gap for "download & run": macOS Gatekeeper needs a
  Developer ID + notarization; Windows needs Authenticode.
