# Análise: adaptar o spannercg para qualquer banco

> **Estado atual:** esta é a análise que precedeu o trabalho. O backend de arquivos SQLite que ela chama de "Fase 0" já existe (`spannercg setup --backend sqlite`, ver o [README](../README.md#run-on-local-files-without-google-cloud)); Postgres e modo compartilhado sem Spanner seguem como possibilidade. Os números e os arquivos citados são do v0.1.19 no momento da análise e podem ter mudado.

Base: fork `Chamoouske/spannercg` (v0.1.19), leitura do código em `src/db`, `src/registry` e `__tests__`.

## Veredito

Viável, com esforço médio-alto. O motivo é que o projeto **já tem uma costura de armazenamento** (`GraphStore`) e **já roda 100% em SQLite local**. O Spanner entra só na hora de publicar e servir o grafo compartilhado. O difícil não é trocar o banco, é replicar a busca e a travessia de grafo.

## Como é hoje

```
código -> extração -> SQLite local (indexa) --push--> Spanner (serve) <- agentes (MCP)
```

- Indexar sempre acontece no SQLite local (`spanner-push.ts`: "LOCAL INDEX, REMOTE SERVE").
- O Spanner é só a cópia compartilhada, lida por todos os agentes.
- Há dois bancos lógicos: um **grafo por repo** (`schema.spanner.sql`) e um **registry** (`schema.registry.sql`) com repos, jobs, símbolos entre repos.

## Onde está o acoplamento

| Área | Arquivos | Acoplamento | Dificuldade |
|---|---|---|---|
| Leitura do grafo | `driver.ts` (interface `GraphStore`, ~35 métodos) | Já neutra, derivada do `QueryBuilder` | Baixa |
| Implementação Spanner | `spanner-store.ts` (3088 linhas) | `UNNEST(@p)`, `@{optimizer_version=6}`, tipos GoogleSQL | Média |
| Busca textual | `spanner-store.ts` ~1100-1300 | `SEARCH()`, `SCORE()`, `SEARCH_SUBSTRING`, colunas `TOKENLIST` | **Alta** |
| Travessia de grafo | `spanner-store.ts` ~2838-2980 | `GRAPH cg_graph MATCH ...` (GQL / Property Graph) | **Alta** |
| Escrita | `spanner-push.ts`, `batching-store.ts`, `batch-budget.ts` | Mutations, `batchWriteAtLeastOnce`, `runTransactionAsync`, limites de bytes do Spanner | Média |
| Schema | `schema.spanner.sql` | `INTERLEAVE IN PARENT`, `STRING(MAX)`, `INT64`, colunas geradas, `CREATE SEARCH INDEX`, `PROPERTY GRAPH` | Média |
| Registry | `registry-store.ts`, `job-ledger.ts`, `schema.registry.sql` | `ARRAY<STRING>`, `BYTES`, commit timestamp, interleave, transações | Média |
| Conexão e setup | `connection-profile.ts`, `spanner-client.ts`, `setup/omni.ts`, `spanner-preflight.ts` | Perfil `cloud` \| `omni`, health check do Omni, Terraform | Baixa a média |

Pontos a favor:
- Um teste de arquitetura (`architecture-guards.test.ts`) já garante que só `spanner-client.ts` importa `@google-cloud/spanner`. O isolamento do SDK é bom.
- Fora de `db/` e `registry/` quase não há SQL do Spanner (portal, context e index não têm).
- `search-shim.ts` já resolve busca com um SQLite em memória, idêntico ao local, para evitar divergência de ranking. A busca já tem um caminho que não depende do Spanner.

## Pontos duros

1. **Paridade de busca.** O próprio código admite que FTS5 e `SEARCH()` ranqueiam diferente e isso muda o resultado das tools. Cada novo banco teria os mesmos problemas, a menos que se use o `search-shim` (SQLite em memória montado a partir da tabela `nodes`).
2. **Travessia GQL.** As consultas `GRAPH cg_graph MATCH ANY ...` não existem na maioria dos bancos. Alternativa: CTE recursiva (`WITH RECURSIVE`) em Postgres/MySQL 8/SQLite, ou BFS por nível no cliente (já existe `getEdgesForNodes`, "uma chamada por nível da fronteira").
3. **Interleave e escala.** O desenho de chaves (`edges` interleaved em `nodes`, `addSplitPoints`) é otimização do Spanner. Em outro banco vira índice comum e pode perder desempenho em grafos grandes.
4. **Testes.** 228 arquivos de teste, 172 citam Spanner; muitos são `*-omni.test.ts` que dependem do emulador Omni.

## Caminho recomendado

Fases, da mais barata para a mais cara:

1. **Fase 0, sem tocar no Spanner.** Provar que o modo "só SQLite" serve de verdade (daemon local + MCP). Hoje o SQLite é só local por máquina, não compartilhado.
2. **Fase 1, interface de backend.** Estender `GraphStore` com a parte de escrita (hoje só `SpannerStore` tem `storeFileBundles`, `deleteFiles`, `insertEdges`) e criar `GraphBackend` com: leitura, escrita, busca, travessia, registry. O `SpannerStore` passa a ser uma implementação.
3. **Fase 2, Postgres como segundo backend.** Melhor candidato por ter `tsvector` para busca, `WITH RECURSIVE` para grafo, `ANY($1)` no lugar de `UNNEST`, e ser comum em times. Busca pode usar o `search-shim` no começo para garantir paridade.
4. **Fase 3, registry portável.** Reescrever `registry-store.ts` e `job-ledger.ts` com SQL padrão (arrays viram `jsonb` ou tabela auxiliar, commit timestamp vira `now()`).
5. **Fase 4, perfil de conexão.** `backend: 'cloud' | 'omni'` vira `'spanner' | 'postgres' | 'sqlite-file' ...` com URL de conexão; Terraform e setup só rodam no ramo Spanner.

Estimativa grosseira (não medida): fases 1 e 2 são o grosso, algo como 3 a 6 semanas para uma pessoa conhecendo o código; fase 3 mais 1 a 2 semanas.

## Riscos e dúvidas

- **Licença:** MIT (`LICENSE`), então fork e adaptação são livres. Manter o aviso de copyright do Google.
- **Manutenção:** o upstream muda rápido (muitos branches `feat/` e `fix/`). Adaptação grande tende a divergir; vale propor a interface de backend ao upstream antes.
- **Dúvida de produto:** para que "qualquer banco"? Se for só rodar sem Google Cloud, **Postgres sozinho** já cobre. Se for compartilhar entre vários times com bancos diferentes, a abstração completa compensa.

## Próximos passos sugeridos

1. Decidir o alvo (só Postgres, ou camada genérica).
2. Rodar `npm install && npm test` no fork para medir quantos testes passam sem emulador.
3. Fazer um protótipo da Fase 1 em uma branch: extrair a interface de escrita sem mudar comportamento.
