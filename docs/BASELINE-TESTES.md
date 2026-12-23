# Linha de base de testes (PER-158)

Medição do fork `Chamoouske/spannercg` sem emulador Spanner Omni e sem credenciais Google, antes de qualquer mudança para o backend SQLite. Nenhum código foi alterado.

## Ambiente

| Item | Valor |
|---|---|
| Data | 2026-12-21 |
| Commit | `b4f3013` (`main` do fork, clone limpo) |
| Node | v26.3.1 (npm 12.2.0) |
| SO | Windows 11 (Git Bash), `core.autocrlf=true` |
| Variáveis `SPANNER*`/`GOOGLE*` | nenhuma definida |
| Omni | não iniciado |

## Comandos

- Medição A (literal do brief): `npm install && npm test` (`vitest run`). Tempo do `npm test`: 221 s.
- Medição B (com `dist/`): `npm run build && npm test`. O build não altera arquivos versionados. Tempo do `npm test`: 217 s.

Motivo da B: `npm test` não compila, e os testes que chamam `dist/bin/codegraph.js` falham sem `dist/`.

## Resumo

| Medição | Arquivos | Testes | Passam | Falham | Ignorados |
|---|---|---|---|---|---|
| A: `npm install && npm test` | 227 (205 ok, 22 com falha) | 3206 | 2775 | 94 | 337 |
| B: com `npm run build` antes | 227 (215 ok, 12 com falha) | 3206 | 2847 | 32 | 327 |

Os 62 testes que falham só em A (11 arquivos) dependem do `dist/` ausente. Nas duas medições o vitest termina com exit 1 também por um erro de hermeticidade (ver Achados).

## Categorias (medição B)

227 arquivos = 171 passam + 22 `*-omni`/`cloud-smoke` ignorados por inteiro + 22 outros ignorados por inteiro + 12 com falha.

| Categoria | Arquivos | Testes |
|---|---|---|
| 1. Passa | 171 (161 sem ignorados, 10 com alguns) | 2847 passam |
| 2. Depende do Spanner/Omni | 22 `*-omni`/`cloud-smoke` + `spanner-store`, `spanner-attach`, `spanner-preflight` + 1 falha | 125 ignorados + 1 falha |
| 3. Ignorado por kernel ou plataforma | 22 totalmente ignorados (2 deles de Spanner, contados na categoria 2) + trechos de arquivos parciais | 170 (kernel) + 32 (plataforma) ignorados |
| 4. Falha por outro motivo | 11 | 31 falhas |

Os 327 testes ignorados fecham assim (análise do TL, reexecução dos arquivos em dúvida):

| Motivo | Testes | Onde |
|---|---|---|
| Spanner/Omni/cloud | 125 | 99 dos `*-omni`/`cloud-smoke` + `spanner-store` 17, `spanner-attach` 6, `spanner-preflight` 3 |
| Kernel nativo não compilado | 170 | 14 `kernel-*` (145), `c-fnptr-kernel-sweep` 2, `strip-cstyle-differential` 23 |
| Plataforma (`process.platform`) | 32 | `terraform-sync-runner` 7, `proxy-connect` 3, `mcp-startup-orphan` 2, `index-orphan-watchdog` 1, `mcp-ppid-watchdog` 1 e 18 dos arquivos parciais |

`spanner-store` é a paridade com `SqliteStore` e fica sem cobertura até haver Omni; é relevante para a Fase 1.

### 1. Passa

`omni-setup.test.ts` (14 testes) passa sem Omni: só valida o setup. Arquivos que passam sem nenhum teste ignorado:

- `adaptive-explore-sizing.test.ts`
- `android-res-exclusion.test.ts`
- `attach-resolver.test.ts`
- `batch-budget.test.ts`
- `batched-ref-cleanup.test.ts`
- `batchwrite-idempotency.test.ts`
- `bounded-framework-ids.test.ts`
- `bulk-window-heal.test.ts`
- `c-fnptr-synthesizer.test.ts`
- `celery-dispatch-synthesizer.test.ts`
- `census.test.ts`
- `cfml-inheritance-resolution.test.ts`
- `cfml-receiver-inference.test.ts`
- `cli-affected-paths.test.ts`
- `cli-daemon-explore.test.ts`
- `cli-no-color.test.ts`
- `cli-node-command.test.ts`
- `cli-query-command.test.ts`
- `cli-repo-flag.test.ts`
- `cli-version.test.ts`
- `closure-collection-synthesizer.test.ts`
- `concurrent-locking.test.ts`
- `config-secret-redaction.test.ts`
- `connection-profile.test.ts`
- `context-ranking.test.ts`
- `context.test.ts`
- `cooperative-yield.test.ts`
- `cpp-preparse-defusal.test.ts`
- `daemon-attach-log.test.ts`
- `daemon-client-liveness.test.ts`
- `daemon-manager.test.ts`
- `daemon-registry.test.ts`
- `db-perf.test.ts`
- `delete-files-concurrent.test.ts`
- `drupal.test.ts`
- `dynamic-boundaries.test.ts`
- `engineer-setup.test.ts`
- `erlang-behaviour-synthesizer.test.ts`
- `exclude-config.test.ts`
- `explore-blast-radius.test.ts`
- `explore-corroboration-ranking.test.ts`
- `explore-nl-stopword-collision.test.ts`
- `explore-output-budget.test.ts`
- `explore-result-count.test.ts`
- `explore-synth-constant-endpoints.test.ts`
- `expo-modules.test.ts`
- `extension-mapping.test.ts`
- `fabric-view.test.ts`
- `fatal-handler.test.ts`
- `field-name-retrieval.test.ts`
- `foundation.test.ts`
- `frameworks.test.ts`
- `frontload-hook.test.ts`
- `function-ref.test.ts`
- `generated-detection.test.ts`
- `gin-middleware-chain.test.ts`
- `git-hooks.test.ts`
- `glyphs.test.ts`
- `goframe.test.ts`
- `grammar-wasm-bytes.test.ts`
- `graph.test.ts`
- `identifier-segments.test.ts`
- `include-config.test.ts`
- `include-ignored-config.test.ts`
- `index-command.test.ts`
- `installer.test.ts`
- `instance-mode-router.test.ts`
- `is-test-file.test.ts`
- `iterate-nodes-by-kind.test.ts`
- `laravel-event-synthesizer.test.ts`
- `liveness-watchdog.test.ts`
- `lombok.test.ts`
- `mcp-catchup-gate.test.ts`
- `mcp-debounce-env.test.ts`
- `mcp-files-path-normalization.test.ts`
- `mcp-require-project-path.test.ts`
- `mcp-stale-slice.test.ts`
- `mcp-staleness-banner.test.ts`
- `mcp-tool-allowlist.test.ts`
- `mcp-tool-annotations.test.ts`
- `mediatr-dispatch-synthesizer.test.ts`
- `multi-repo-workspace.test.ts`
- `mybatis-extractor-robustness.test.ts`
- `nix-option-synthesizer.test.ts`
- `node-file-view.test.ts`
- `node-sqlite-backend.test.ts`
- `node-version-check.test.ts`
- `object-literal-methods.test.ts`
- `object-registry-synthesizer.test.ts`
- `omni-setup.test.ts`
- `orphaned-refs-sweep.test.ts`
- `parse-pool.test.ts`
- `path-budget.test.ts`
- `php-property-receiver-resolution.test.ts`
- `pinia-store-synthesizer.test.ts`
- `plugin-manifests.test.ts`
- `portal-code-search.test.ts`
- `portal-collect.test.ts`
- `portal-dashboard.test.ts`
- `portal-metrics.test.ts`
- `portal-render.test.ts`
- `ppid-watchdog.test.ts`
- `pr19-improvements.test.ts`
- `push-plan.test.ts`
- `query-pool.test.ts`
- `react-hoc-component.test.ts`
- `react-native-bridge.test.ts`
- `redux-thunk-synthesizer.test.ts`
- `remove-binary.test.ts`
- `repo-router.test.ts`
- `restore-incoming-scoped.test.ts`
- `rn-event-channel.test.ts`
- `rtk-query-synthesizer.test.ts`
- `same-name-disambiguation.test.ts`
- `scip-adapter.test.ts`
- `scip-derived-bridges.test.ts`
- `scip-guard.test.ts`
- `scip-persistence.test.ts`
- `scip-phonebook.test.ts`
- `scip-sync.test.ts`
- `search-query-parser.test.ts`
- `segment-vocab.test.ts`
- `setup-wizard.test.ts`
- `sidekiq-dispatch-synthesizer.test.ts`
- `source-provider.test.ts`
- `spanner-clamp.test.ts`
- `spanner-init-setup.test.ts`
- `spring-event-synthesizer.test.ts`
- `sqlite-backend.test.ts`
- `stamp-dominant-cache.test.ts`
- `startup-handshake.test.ts`
- `status-json.test.ts`
- `status-text.test.ts`
- `stdin-teardown.test.ts`
- `strip-comments.test.ts`
- `subprocess-timeouts.test.ts`
- `swift-objc-bridge-resolver.test.ts`
- `swift-objc-bridge.test.ts`
- `symbol-lookup.test.ts`
- `symbol-parser.test.ts`
- `sync-bridge-resynthesis.test.ts`
- `sync-rebinding.test.ts`
- `sync.test.ts`
- `synthesis-progress.test.ts`
- `synthesis-tail-scaling.test.ts`
- `terraform-template.test.ts`
- `ts-field-classification.test.ts`
- `unparseable-file-tracking.test.ts`
- `update-check.test.ts`
- `upgrade.test.ts`
- `vue-store-extraction.test.ts`
- `vuex-dispatch-synthesizer.test.ts`
- `wal-deferral.test.ts`
- `wal-heal.test.ts`
- `wasm-runtime-flags.test.ts`
- `watch-policy.test.ts`
- `watcher.test.ts`
- `worktree-detection.test.ts`
- `integration/full-pipeline.test.ts`
- `integration/lru-cache.test.ts`
- `integration/mcp-input-limits.test.ts`

Passam com alguns testes ignorados (ok / ignorados): `daemon-bind-failure` (3/1), `daemon-socket-fallback` (8/6), `db-reopen-on-replace` (2/4), `installer-targets` (165/2), `mcp-unindexed` (7/1), `resolver-pool-sizing` (9/1), `security` (46/2), `spanner-preflight` (5/3, os 3 são Spanner), `strip-cstyle-differential` (46/23, kernel), `unsafe-index-root` (4/1).

### 2. Depende do Spanner/Omni

Ignorados por inteiro (skip automático sem Omni/credenciais), 99 testes:

- `batchwrite-byte-cap-omni.test.ts` (1 ignorados)
- `batchwrite-recovery-omni.test.ts` (4 ignorados)
- `cli-cross-repo-omni.test.ts` (10 ignorados)
- `cloud-smoke.test.ts` (6 ignorados)
- `cross-repo-failures-omni.test.ts` (20 ignorados)
- `cross-repo-mcp-omni.test.ts` (5 ignorados)
- `drop-repo-omni.test.ts` (3 ignorados)
- `engineer-attach-omni.test.ts` (4 ignorados)
- `full-journey-omni.test.ts` (6 ignorados)
- `multi-repo-explore-omni.test.ts` (6 ignorados)
- `registry-chaos-omni.test.ts` (1 ignorados)
- `registry-data-plane-omni.test.ts` (1 ignorados)
- `registry-drift-chain-omni.test.ts` (1 ignorados)
- `registry-failure-matrix-omni.test.ts` (16 ignorados)
- `registry-job-lifecycle-omni.test.ts` (1 ignorados)
- `registry-ledger-omni.test.ts` (1 ignorados)
- `registry-plumbing-omni.test.ts` (1 ignorados)
- `scip-sync-omni.test.ts` (1 ignorados)
- `spanner-push-auto-omni.test.ts` (1 ignorados)
- `spanner-shard-omni.test.ts` (1 ignorados)
- `stateless-writer-omni.test.ts` (4 ignorados)
- `stored-source-omni.test.ts` (5 ignorados)

Também ignorados por depender do Spanner: `spanner-store` (17), `spanner-attach` (6) e `spanner-preflight` (3, parcial). Total: 125.

Falha ligada ao Spanner (1 teste):

| Arquivo | Teste | Causa |
|---|---|---|
| `spanner-client.test.ts` | health check Omni com servidor HTTP/1.1 comum | O teste espera `NON_GRPC` ou `UNAVAILABLE` e recebe `ECONNREFUSED`. Código do cliente Spanner; não precisa de Omni. |

### 3. Ignorados por kernel ou plataforma

Totalmente ignorados, não Spanner (20 arquivos): `c-fnptr-kernel-sweep`, 14 `kernel-*` (`ccpp`, `csharp`, `dart`, `grammar`, `kotlin`, `lua`, `php`, `r`, `ruby`, `rustlang`, `scaffold`, `scala`, `swift`, `tsjs`) por kernel nativo não compilado; `terraform-sync-runner`, `proxy-connect`, `mcp-startup-orphan`, `index-orphan-watchdog`, `mcp-ppid-watchdog` por plataforma. Os outros 2 totalmente ignorados são `spanner-store` e `spanner-attach` (categoria 2).

### 4. Falha por outro motivo (não Spanner), medição B

| Arquivo | Falhas | Causa |
|---|---|---|
| `arkts-resolution.test.ts` | 7 | `EPERM` ao apagar diretório temporário no Windows |
| `frameworks-integration.test.ts` | 3 | `EPERM` ao apagar diretório temporário |
| `mcp-daemon.test.ts` | 4 | `EPERM` ao apagar diretório temporário |
| `mcp-initialize.test.ts` | 3 | `EPERM` ao apagar diretório temporário |
| `mcp-roots.test.ts` | 3 | `EPERM` ao apagar diretório temporário |
| `resolution.test.ts` | 4 | `EPERM` ao apagar diretório temporário |
| `out-of-repo-scratch.test.ts` | 2 | sobra `spannercg-scratch-*` no `$TMPDIR` ao fim do teste (passa pelo fluxo de push ao Spanner, mas falha por limpeza no Windows) |
| `setup-global-config.test.ts` | 0 | corrigido em PER-168 (antes: 2, gravava no perfil real; ver Achado 1) |
| `architecture-guards.test.ts` | 1 | CRLF do checkout no Windows (`core.autocrlf=true`): com `README.md` e `omni-start.sh` em LF passa 11/11. Confirmado pelo TL. |
| `extraction.test.ts` | 1 | timeout de 5 s (Kotlin multiplatform), possível lentidão |
| `value-reference-edges.test.ts` | 1 | timeout de 5 s (Kotlin), possível lentidão |

Depois desta medição, a PER-181 corrigiu as 3 falhas de `mcp-initialize.test.ts` (o CLI se reexecutava para ligar `--liftoff-only`, o teste matava só o invólucro e apagava a pasta com o servidor ainda vivo) e deu 30 s por teste ao `function-ref.test.ts` (abrir o banco recém-criado na manutenção pós-index chega a parar 2 a 5 s no Windows; a origem da pausa não foi confirmada). `mcp-roots.test.ts` segue falhando e também inicia o servidor sem as flags.

Nenhuma dessas 31 falhas exige o Spanner. Os `EPERM` e timeouts parecem específicos do Windows; os timeouts variam entre execuções (A: `extraction`, `mcp-unindexed`; B: `extraction`, `value-reference-edges`) e `mcp-daemon` falhou 9 vezes em A e 4 em B, então esses números têm ruído.

## Medição A: o que falhou só por falta de `dist/`

`cli-affected-paths`, `cli-no-color`, `cli-node-command`, `cli-query-command`, `cli-repo-flag`, `cli-version`, `index-command`, `spanner-init-setup`, `status-json`, `liveness-watchdog`, `mcp-unindexed` (e parte de `mcp-daemon`/`out-of-repo-scratch`): passam ou melhoram depois de `npm run build`.

## Achados

1. **A suíte gravava na config real do usuário (Windows)** (corrigido em PER-168): `setup-global-config.test.ts` passava só `XDG_CONFIG_HOME`, e sem `APPDATA` o `globalConfigDir` caía em `~/AppData/Roaming`. Agora o teste passa os dois e o `setupFiles` aponta `HOME`/`USERPROFILE` para o mesmo diretório temporário; `hermetic-home.test.ts` cobre o caso de um env vazio. Mesmo assim, ao rodar a suíte num perfil que importa, use `USERPROFILE`/`APPDATA` em sandbox.
2. `npm test` não compila; vários testes exigem `npm run build` antes.
3. `npm install` avisa de 30 vulnerabilidades (5 críticas) e bloqueia scripts de `esbuild` e `protobufjs`; os testes rodaram assim mesmo.
4. A suíte roda sem Omni e sem credenciais: os testes de Spanner se ignoram sozinhos. A dependência do Spanner na linha de base é de 125 ignorados e 1 falha.

## Fora de escopo / não verificado

- Linux/macOS não medidos; o CI do projeto pode ter resultado diferente.
- Medição repetida para quantificar a variação dos timeouts.
