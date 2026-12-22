# SpannerCG

**A code graph for your AI agents. It runs on local files, with no Google Cloud account.** SpannerCG indexes a repo into a SQLite file inside it (`.spannercg/spannercg.db`, with full-text search) and serves that graph to your agent over MCP. Ask how something works and get the exact source, the call paths, and the blast radius in one call. You need Node.js 22.16+ or 24+ and nothing else: no `gcloud`, no Docker, no credentials, no network.

For a team that wants one **shared** graph, SpannerCG can also serve it from Google Cloud Spanner (cloud) or a local [Spanner Omni](#run-locally-with-spanner-omni-instead-of-cloud-spanner) container. These are options, not requirements; the `@google-cloud/spanner` SDK is an optional dependency and is never loaded in sqlite mode.

**Quick start (no Google):**

```bash
git clone https://github.com/Chamoouske/spannercg.git
cd spannercg && npm ci && npm run build && npm link   # installs the `spannercg` command
spannercg setup --backend sqlite                       # saves the profile, wires your agents
cd <your-project> && spannercg index                   # builds <your-project>/.spannercg/spannercg.db
```

Then restart your agent and ask it a "how does X work?" question. Details: [Install the CLI](#install-the-cli-platform-team-and-other-coding-agents) and [Run on local files, without Google Cloud](#run-on-local-files-without-google-cloud).

<img src="https://raw.githubusercontent.com/cloudspannerecosystem/spannercg/main/assets/dashboard-repo-details.png" alt="SpannerCG dashboard showing every repo on the shared instance, with one repo's details expanded" width="900" />

## Table of contents

- [The two roles (shared Spanner mode)](#the-two-roles)
- [Get started](#get-started)
  - [Install as an agent plugin (shared Spanner mode only)](#install-as-an-agent-plugin-shared-spanner-mode-only)
  - [Install the CLI (platform team and other coding agents)](#install-the-cli-platform-team-and-other-coding-agents)
  - [Connect as an individual engineer](#connect-as-an-individual-engineer)
  - [Onboard repos as the platform team](#onboard-repos-as-the-platform-team)
  - [Configure your agents](#configure-your-agents)
  - [Run locally with Spanner Omni instead of Cloud Spanner](#run-locally-with-spanner-omni-instead-of-cloud-spanner)
- [Documentation](#documentation)
- [Language support](#language-support)
- [License](#license)

## The two roles

SpannerCG serves one shared code graph to a whole team. Which commands you run depends on which side of that graph you're on:

| | Platform team: runs the graph | Individual engineer: uses the graph |
|---|---|---|
| **Goal** | Onboard repos and keep their graphs fresh on the shared instance. | Get accurate answers in your agent about any onboarded repo. |
| **One-time setup** | `spannercg setup` provisions or verifies the instance. | Install the SpannerCG plugin (or run `spannercg connect`) to connect to your team's instance. |
| **Per repo** | `census`, then `index` to publish; `sync` to keep fresh. | Nothing. Open the repo; your agent attaches automatically. |
| **Indexing** | Yes, with a SCIP artifact for compiler-verified references. | Never. Reads the published graph. |
| **What's committed** | A small `spannercg.json`: the repo ID and exclude patterns, never cloud coordinates. | Nothing. You clone what the platform team set up. |
| **Main commands** | `setup`, `census`, `index`, `sync`, `repos`, `status --dashboard`, `drop-repo` | `connect`, then `repos` to browse. Your agent does the rest. |

## Get started

Every step is one command plus what you should see. SpannerCG runs on Node.js 22.16+ or 24+.

### Install as an agent plugin (shared Spanner mode only)

> **Not for sqlite mode.** The plugins below launch the published upstream package (`npx @google-cloud/spannercg@…`), which has no sqlite backend. For the local, no-Google mode use the CLI installed from this fork (next section).

If your platform team already runs a shared SpannerCG instance, install SpannerCG directly as a plugin in **Antigravity**, **Claude Code**, or **Codex**:

- **Antigravity:**

  ```bash
  agy plugin install https://github.com/cloudspannerecosystem/spannercg/plugin
  ```

- **Claude Code:**

  ```bash
  claude plugin marketplace add cloudspannerecosystem/spannercg
  claude plugin install spannercg@spannercg
  ```

- **Codex:**

  ```bash
  codex plugin marketplace add cloudspannerecosystem/spannercg
  codex plugin add spannercg@spannercg
  ```

After installing, open your agent and ask it to **"Set up SpannerCG"** (or invoke `/spannercg-setup` in Antigravity or `/spannercg:spannercg-setup` in Claude Code) to verify Google Cloud credentials and connect to your team's Spanner instance. You can also run `npx -y @google-cloud/spannercg connect` once in your terminal (recommended in sandboxed environments like Codex). SpannerCG hot-reloads `~/.config/spannercg/config.json` automatically — no restart required.

For Claude Code tool permissions and team-wide automatic repo setup, see [Use SpannerCG with your AI agent](using-spannercg.md#install-as-an-agent-plugin-recommended).

**Using other coding agents, or onboarding repos as the platform team?** Use the CLI installation below instead.

### Install the CLI (platform team and other coding agents)

This is the way to install the fork, and the only way for sqlite mode. The fork is **not published to npm**, and the published `@google-cloud/spannercg` is the upstream package without sqlite: do not install it (`spannercg install` and `spannercg setup` never do). Install from a clone, which also works for platform teams onboarding repositories (`setup`, `census`, `index`, `sync`) and for engineers using other coding agents:

1. Check your Node.js version:

   ```bash
   node --version
   ```

   If the version is below 22.16, install Node.js LTS:

   ```bash
   nvm install --lts && nvm use --lts
   ```

   With Homebrew, run `brew install node` (or `brew upgrade node`) instead.

2. Install the CLI from a clone of the fork:

   ```bash
   git clone https://github.com/Chamoouske/spannercg.git
   cd spannercg
   npm ci
   npm run build
   npm link
   ```

   `npm link` puts the `spannercg` command on your PATH and points it at this clone. Keep the clone; to update, run `git pull`, `npm ci` and `npm run build` in it. (The package keeps the name `@google-cloud/spannercg` inside `package.json`; that is only a name, it is not the upstream release.)

3. Confirm that it resolves:

   ```bash
   spannercg --version
   ```

### Connect as an individual engineer

Your platform team has onboarded the repos. Your whole setup is one command.

1. Sign in to Google Cloud, then connect this machine. Get the project, instance, and registry database names from your platform team, who also grants you the `roles/spanner.databaseReader` role on the instance:

   ```bash
   gcloud auth application-default login
   spannercg connect
   ```

   The output is similar to the following. Your answers follow the `│` marks:

   ```
   ┌  Connect this machine to your team's remote codebase knowledge
   │
   ◆  Google Cloud project id
   │  acme-prod
   │
   ◆  Spanner instance id
   │  spanner-code-knowledge
   │
   ◆  Registry database name
   │  spannercg-reg
   │
   ◇  Checking Google Cloud credentials…
   ◇  Checking access to the remote codebase knowledge…
   │
   ●  Connected — 12 repositories are served from this instance.
   ●  Saved to ~/.config/spannercg/config.json. Repos that commit a "repoId" now attach automatically.
   │
   ◆  Add the spannercg server to your coding agents now?
   │  Yes
   │
   └  Done — open any onboarded repo in your agent and just ask.
   ```

2. Open an onboarded repo in your coding agent's workspace (Claude Code, Cursor, and others), and ask:

   > "How does a payment request reach the database?"

   The answer quotes the relevant source, the call paths between the symbols, and what depends on them. In a repo that isn't onboarded, the agent falls back to its built-in tools.

3. Ask about repos you haven't cloned. List what the instance serves:

   ```bash
   spannercg repos
   ```

   The output is similar to the following:

   ```
   Repos on instance spanner-code-knowledge:

     acme/payments-service · 6787b7c5 · java, python
     acme/checkout-web · 9f8e7d6c · typescript
     acme/inventory · 55aa01b2 · go
   ```

   Name any of them in your question:

   > "In `acme/inventory`, how does a stock reservation get released when an order is cancelled?"

   You get the same kind of answer, for a repo you never checked out. If your agent uses its generic tools instead, say "use spannercg" once.

**Note:** That's the whole engineer setup. For agent configuration details, questions across repos, code search in the dashboard, and troubleshooting, see the detailed guide: [Use SpannerCG with your AI agent](using-spannercg.md).

### Onboard repos as the platform team

1. Provision the shared instance once. SpannerCG runs on a Spanner Enterprise edition instance that autoscales between 1 and 3 nodes (to provision the instance, catalog database, IAM, keyless CI, and an optional scheduled sync job with Terraform instead, see [Deploy SpannerCG with Terraform](terraform/README.md)):

   ```bash
   gcloud auth application-default login
   spannercg setup
   ```

   The output is similar to the following. Your answers follow the `│` marks:

   ```
   ┌  spannercg setup
   │
   ◆  What do you want to do?
   │  Provision or manage the shared instance
   │
   ◇  Checking gcloud credentials…
   ●  Signed in as you@acme.com
   │
   ◆  GCP project
   │  acme-prod
   │
   ◆  Spanner instance
   │  Create "spanner-code-knowledge"   (Enterprise · autoscales 1–3 nodes · recommended)
   │
   ◆  Region config
   │  regional-us-central1
   │
   ◆  Create "spanner-code-knowledge" in acme-prod (regional-us-central1)?
   │  Yes
   │
   ◇  Creating "spanner-code-knowledge"…
   ●  Created "spanner-code-knowledge" ✓
   │
   ◆  Configuration complete — Saved to ~/.config/spannercg/config.json
   │
   └  Ready. Onboard a repo:  cd <repo> && spannercg census  then  spannercg index --scip <artifact>
   ```

2. Scope the corpus before you index. `census` classifies the repo's files and excludes the test fixtures that would degrade answer accuracy:

   ```bash
   cd your-project
   spannercg census
   ```

   The output is similar to the following:

   ```
   Backend: instance spanner-code-knowledge   (machine config from setup)
   Census — ~/code/payments-service
     1,482 indexable files · 1,210 code · 214 fixtures · 58 generated

     language        files            SCIP
     java              861  ████████░░░░  → scip-java
     python            621  █████░░░░░░░  → scip-python

   Recommended excludes (written to spannercg.json)
     **/__fixtures__/           −214   test fixtures — snippet/data files that poison name resolution

   To be indexed — 1,268 files across these directories (top 3)
     src                                    1,102
     scripts                                  108
     tools                                     58

   ✓ Added 1 exclude pattern to spannercg.json
   ```

3. Build the graph and publish it. Use [SCIP](https://github.com/sourcegraph/scip) indexes from your CI build; they make symbol references compiler-exact. Pass one `--scip` per compiler toolchain:

   ```bash
   spannercg index --scip ci-artifacts/scip-java.scip --scip ci-artifacts/scip-python.scip
   ```

   The output is similar to the following:

   ```
   ℹ Backend: instance spanner-code-knowledge · project acme-prod   (machine config from setup)
   ◆  Publish this repo's codebase knowledge as "acme/payments-service" (database cg-acme-payments-service)?
   │  Yes
   │
   ●  Bound — repoId written to spannercg.json (commit it; corpus settings kept, no cloud coordinates stored)
   ℹ Corpus: excludes from spannercg.json (**/__fixtures__/)
   ┌  Building codebase knowledge
   │
   ◆  Indexed 1,268 files
   │
   ●  18,450 symbols, 61,204 relationships in 24s
   │
   ◆  Remote codebase knowledge: updated 1,268 files (0 unchanged) in 41s
   │
   ◆  Symbol catalog: recorded 1,268 files (0 unchanged) in 6s
   │
   └  Done
   ```

   **Note:** `spannercg index` also works without `--scip`; symbol references then resolve by best-effort name matching until you add an artifact. To produce the artifacts, see [SCIP build recipes](docs/examples/scip-build-recipes/README.md).

4. Commit the repo ID that `index` wrote. The committed ID is how engineers get access: when they ask questions in a clone, their coding agent reads it to find the repo's knowledge on the shared instance. The file carries only the repo's name and your corpus settings, never a project, instance, or database name:

   ```bash
   git add spannercg.json && git commit -m "spannercg: onboard to shared graph"
   ```

   Repeat `census` and `index` for each repo. They all share the one instance, and engineers reach any of them by name.

5. Keep it fresh. After changes merge, sync transfers only the changed files:

   ```bash
   spannercg sync
   ```

   The output is similar to the following:

   ```
   ┌  Syncing codebase knowledge
   │
   ◆  Synced 3 changed files
   │
   ●  3 modified — 41 symbols updated in 1.2s
   │
   └  Done
   ```

6. See the instance. List what's indexed:

   ```bash
   spannercg repos
   ```

   The output is similar to the following:

   ```
   Repos on instance spanner-code-knowledge:

     acme/payments-service · 6787b7c5 · java, python
     acme/checkout-web · 9f8e7d6c · typescript
     acme/inventory · 55aa01b2 · go
   ```

   To watch it live instead, start the dashboard:

   ```bash
   spannercg status --dashboard
   ```

   The output is `SpannerCG status dashboard is live at http://127.0.0.1:7317/`. The page refreshes itself:

   <img src="https://raw.githubusercontent.com/cloudspannerecosystem/spannercg/main/assets/dashboard.png" alt="SpannerCG status dashboard" width="880" />

7. Remove a repo when its graph is no longer needed:

   ```bash
   spannercg drop-repo acme/payments-service
   ```

   The command shows what it will delete and asks you to type the repo ID to confirm. Pass `--yes` in scripts. The output is similar to the following:

   ```
   ┌  Deleting the remote codebase knowledge for "acme/payments-service"
   │
   ◇  This deletes ────────────────────────────────────────────────╮
   │                                                               │
   │  graph database   cg-acme-payments-service                    │
   │  registry rows    1,268 files · 18,450 defs · 61,204 refs     │
   │  last indexed     6787b7c5fb4b                                │
   │  local spannercg.json keeps its repoId and excludes —         │
   │  a re-index reuses them                                       │
   │                                                               │
   │  Attached readers lose access until the repo is re-indexed.   │
   │                                                               │
   ├───────────────────────────────────────────────────────────────╯
   │
   ●  registry: repo record removed
   │
   ●  graph: database cg-acme-payments-service dropped
   │
   ◆  Kept your corpus settings (1 exclude pattern) — a re-index will use them.
   │
   └  Re-index anytime:  spannercg index
   ```

**Note:** These six steps cover one repo's happy path. For syncing from CI, dropping and re-adding repos, monitoring, and troubleshooting, see the detailed guide: [Manage repos on the shared instance](repo-management.md).

### Configure your agents

`spannercg connect` offers this step at the end. To run it separately:

```bash
spannercg install
```

The installer lists the detected agents — Claude Code, Cursor, Codex CLI, opencode, Hermes Agent, Gemini CLI, Antigravity, and Kiro — and marks each one configured. Restart your agent session afterward; agents read MCP configuration at session start.

To confirm that it works, ask your agent a "how does X work?" question and check that it calls `spannercg_explore`. One call should answer it.

To remove the server from every agent it was installed into:

```bash
spannercg uninstall
```

Project graphs and your machine configuration are left untouched. To remove the CLI itself, run `npm unlink -g @google-cloud/spannercg` (then delete the clone if you like).

### Run on local files, without Google Cloud

No `gcloud`, no Docker, no credentials. One command creates the machine's registry file, saves the profile and adds the MCP server to your coding agents. It adds only the server: no auto-allow permission rules and no prompt hook (`spannercg install` offers those), and it never runs `npm install -g`. If `spannercg` is not on your PATH it tells you, since agents need it there to launch the server. A saved registry path that is not valid is replaced by the default; `--reconfigure` goes back to the default on purpose:

```bash
spannercg setup --backend sqlite     # --no-agents skips the agent wiring
cd <your-project> && spannercg index
```

Each project keeps its own graph in `<project>/.spannercg/spannercg.db`; the only file shared by the machine is `registry.db` next to `config.json` (set another path with `SPANNERCG_SQLITE_REGISTRY`). `spannercg repos`, `status` and `drop-repo` read that registry. Cross-repo `--repo` queries need a shared Spanner instance, except `status --repo`. SpannerCG refuses a `.spannercg` folder that is a symbolic link or junction, or that contains one; `spannercg uninit` removes the link itself and leaves its target alone. In the interactive `spannercg setup` menu this is the first (suggested) option. Switching later to Cloud Spanner or Omni asks for confirmation and leaves the local files on disk.

### Run locally with Spanner Omni instead of Cloud Spanner

To run SpannerCG entirely on your own machine without a Google Cloud project, `gcloud`, or ADC credentials, use **Spanner Omni** in Docker (see the [Spanner Omni setup guide](https://docs.cloud.google.com/spanner-omni/setup) and [editions and licensing overview](https://docs.cloud.google.com/spanner-omni/editions-overview)). Spanner Omni mode is intended for local single-machine experimentation and development; for shared team or enterprise production deployments, use Google Cloud Spanner:

1. Start the local Spanner Omni container with `--network host`, `--cpus=4`, and a named Docker volume (`-v spannercg-omni:/spanner`) so your catalog and graph databases persist across container restarts:

   ```bash
   docker run -d --name spannercg-omni --network host --cpus=4 -v spannercg-omni:/spanner \
     us-docker.pkg.dev/spanner-omni/images/spanner-omni:2026.r4-lts.1 start-single-server
   ```

   **Platform & resource notes:**
   - **Linux `x86_64`:** Run the `docker run` command above directly. Spanner Omni's `start-single-server` mode binds its internal and gRPC API services strictly to loopback (`127.0.0.1:15000`), so `--network host` is required (`-p 15000:15000` bridge forwarding cannot reach loopback inside the container).
   - **macOS:** See the [Spanner Omni setup documentation](https://docs.cloud.google.com/spanner-omni/setup). If you run the container under Docker Desktop, host networking (opt-in, Docker Desktop 4.34+: **Settings -> Resources -> Network -> Enable host networking**) is required.
   - **CPU & memory sizing:** The example above uses `--cpus=4` (Spanner Omni recommends 4 GB of RAM per vCPU, or 16 GB at `--cpus=4`; use `--cpus=2` on memory-constrained workstations). For edition and licensing details, see the [Spanner Omni editions overview](https://docs.cloud.google.com/spanner-omni/editions-overview).

2. Configure this machine for local Spanner Omni (or run `spannercg setup` interactively and choose **Use local Spanner Omni**):

   ```bash
   # Default local Spanner Omni gRPC port (localhost:15000)
   spannercg setup --backend omni

   # Or specify a custom local loopback port (for example, localhost:15001)
   spannercg setup --backend omni --endpoint localhost:15001
   ```

   `setup` verifies that the target endpoint is healthy (`SERVING`), bootstraps the local `codegraph-registry` catalog database, saves `{ "backend": "omni", "endpoint": "localhost:15000", "registryDatabase": "codegraph-registry" }` (or your custom `--endpoint`) to `~/.config/spannercg/config.json`, and offers to wire MCP into your local coding agents. To switch an already-configured machine to a different local port later, pass `--reconfigure` (for example, `spannercg setup --backend omni --endpoint localhost:15001 --reconfigure`).

3. Index and manage repositories locally on your machine:

   ```bash
   cd your-project
   spannercg census
   spannercg index --store-source
   ```

   From then on, `spannercg sync`, `spannercg repos`, `spannercg status --dashboard`, `spannercg drop-repo`, and `spannercg_explore` in your coding agent all work against `omni @ localhost:15000`.
   - **Note on `drop-repo` with Spanner Omni:** Because Spanner Omni executes `DropDatabase` lazily in the background, `spannercg drop-repo` verifies that the wiped database is clean and retains an empty database shell (`graph: verified clean (<db> — empty database shell kept for re-index on Omni)`) so an immediate `spannercg index` on the same repo can re-index cleanly without racing a background drop.
   - **Note for SpannerCG contributors:** Running the `*-omni.test.ts` integration suites against a local container (`SPANNERCG_OMNI_ENDPOINT=127.0.0.1:15000`) creates and drops only run-scoped temporary databases (`cg-*`) in `afterAll`, leaving your local `codegraph-registry` and indexed repos untouched.

#### Spanner Omni on another machine (explicit opt-in)

By default `--endpoint` accepts only `localhost`, `127.0.0.0/8` and `::1`. To use an Omni server that runs on another host of your network, add `--allow-remote-endpoint`:

```bash
spannercg setup --backend omni --endpoint omni.lan:15000 --allow-remote-endpoint
```

The opt-in is saved next to the endpoint as `"allowRemoteEndpoint": true` in `config.json`, and only for that endpoint: a later `setup` with a different remote host needs the flag again. For scripts and CI, set `SPANNERCG_SPANNER_ALLOW_REMOTE_ENDPOINT=1` together with `SPANNERCG_SPANNER_BACKEND=omni` and `SPANNERCG_SPANNER_ENDPOINT`.

> **Security:** the connection is plaintext gRPC with no TLS and no authentication. Anyone who can reach the port can read and write your graphs. Use it only on a network you trust (a VPN or a private LAN). To avoid the opt-in altogether, forward the port over SSH (`ssh -L 15000:localhost:15000 <host>`) and keep `--endpoint localhost:15000`.

`0.0.0.0` and `::` (listen addresses), `https://`, user info (`user@host`) and paths are refused even with the flag. The host must accept a connection from this machine; `setup` checks its health before it saves anything.

## Documentation

The quick start above covers the main path. The guides cover the rest:

- [Manage repos on the shared instance](repo-management.md): onboarding many repos, syncing from CI, dropping and re-adding a repo, the live dashboard, and troubleshooting. For the platform team.
- [Use SpannerCG with your AI agent](using-spannercg.md): agent configuration, questions across repos, code search in the dashboard, and troubleshooting. For every engineer.
- [SCIP build recipes](docs/examples/scip-build-recipes/README.md): how to build compiler-exact index artifacts in CI for each language.
- [Analysis: adapting SpannerCG to other databases](docs/ANALISE-MULTI-BANCO.md) (in Portuguese): where the code is coupled to Spanner and the phased plan that led to the sqlite backend.
- [Test baseline](docs/BASELINE-TESTES.md) (in Portuguese): which test files fail on a clean Windows checkout and why. For contributors.
- [Deploy SpannerCG with Terraform](terraform/README.md): Infrastructure as Code for the shared Enterprise instance, catalog database, optional pre-created repo databases, IAM, keyless CI (Workload Identity Federation), and an optional Cloud Run + Cloud Scheduler sync job. For the platform team.

## Language support

Every supported language gets the same treatment: full structural extraction and cross-file resolution into one graph, with no per-language setup.

TypeScript · JavaScript · ArkTS · Python · Go · Rust · Java · C# · VB.NET · PHP · Ruby · C · C++ · CUDA · Objective-C · Metal · Swift · Kotlin · Scala · Dart · Lua · Luau · R · Nix · Erlang · CFML · COBOL · Solidity · Terraform/OpenTofu · Svelte · Vue · Astro · Liquid · Pascal/Delphi

Compiler-verified accuracy through `--scip` is available for TypeScript/JavaScript, Python, Java, Kotlin, C#, Go, Rust, Ruby, and C/C++. Every other language indexes with best-effort reference resolution.

Multi-language repos index into one graph across all their languages. Pass a separate SCIP artifact per language, such as `spannercg index --scip scip-java.scip --scip scip-python.scip`, so each language gets compiler-verified accuracy.

## License

Licensed under the [MIT License](LICENSE).

SpannerCG is based on and derived from [CodeGraph](https://github.com/colbymchenry/codegraph) by Colby Mchenry, originally released under the MIT License. Both copyright notices are preserved in [LICENSE](LICENSE).

## Security & Terms

Eligibility for the [Google Open Source Software Vulnerability Rewards Program](https://bughunters.google.com/open-source-security) is determined by the [Google Open Source Software Vulnerability Reward Program Rules](https://bughunters.google.com/about/rules/open-source/google-open-source-software-vulnerability-reward-program-rules).

Use of Google Cloud Spanner is subject to the [Google Cloud Terms of Service](https://cloud.google.com/terms/).
