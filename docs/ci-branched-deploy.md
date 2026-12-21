# Deploy ramificado por detecção de mudanças (CI)

O job `deploy-ec2` (`.github/workflows/ci.yml`) resolve um **escopo** por push à
`release/hawkbit-api` e só reconstrói os containers afetados. O hawkBit só reinicia
quando seu código muda — dispositivos nunca perdem a janela de polling por causa
de alterações na dashboard ou na API.

## Estado de referência

`~/Ninbus-api/.deployed-sha` (no EC2) guarda o último SHA efetivamente deployado.
Todo deploy começa com `git diff --name-only <antigo>..<novo>` contra ele.
Ausente ou fora do histórico (primeira execução, force-push) → escopo `full`.
Gravado ao final de cada deploy bem-sucedido, inclusive nos de escopo `none`.

## Matriz de caminhos → escopo

| Caminhos | Escopo | Efeito |
|---|---|---|
| `apps/dashboard/**` | `dashboard` | build + `up -d --no-deps dashboard` |
| `src/**`, `drizzle/**`, `Dockerfile`, `package.json`, `bun.lock*` | `api` | build + `up -d --no-deps api`; migrations Drizzle aplicadas no boot |
| `docker/hawkbit/**` | `hawkbit` | build + `up -d --no-deps hawkbit` (~3 min de DDI indisponível; API responde 503 protegida) |
| `docker/nginx/**` | `nginx` | build + `up -d --no-deps nginx` (blip de segundos no proxy) |
| `docs/**`, `tests/**`, `.github/**`, `*.md`, `.gitignore`, `.env.example` | `none` | nenhum container alterado; `.deployed-sha` avança |
| Qualquer outro caminho (infra) | `full` | fluxo clássico: `down -v` + `system prune -a --volumes` + `up --build --force-recreate` |

**Múltiplas áreas no mesmo diff → `full`** (ex.: dashboard + api juntos).

`.github/**` não deploya nada: o workflow roda no runner, não em container. Um
merge que só altera o CI avança o `.deployed-sha` sem tocar nos services.

## Conexão SSH

O build remoto roda dentro da sessão SSH (`next build` do dashboard leva 10+ min
no EC2 e fica sem output durante o type-check). O `ssh_opts` usa
`ServerAliveInterval=30` / `ServerAliveCountMax=40` para a sessão ociosa não ser
derrubada no meio do build. Se cair mesmo assim, nada foi trocado (o `up` vem
depois do build) e o `.deployed-sha` não avança: basta **Re-run failed jobs**.

## Botão manual (workflow_dispatch)

Input `escopo` na tela "Run workflow": `auto` (padrão, detecção por diff) ou força
`full` / `api` / `dashboard` / `hawkbit` / `nginx`. Caso típico do `full` manual:
`.env` editado direto no server (fora do git, invisível ao diff).

Dispatch só deploya quando disparado de `release/hawkbit-api`; de outra branch roda
apenas lint + testes.

## Prune

- Escopos seletivos: `docker image prune -f` (apenas dangling) — preserva o cache
  de build do hawkBit, o mais caro de reconstruir.
- `full`: `docker system prune -a --volumes -f`, como sempre.

## Rollback

`git revert` do commit e push — o diff detecta a área e reimplanta só o afetado.
Estado completo na mão: dispatch com `escopo=full`.

## Teste local

`scripts/simulate-deploy.sh <escopo>` extrai o script de deploy direto do `ci.yml` e o roda contra o Docker Compose local — sempre testa o código real, nunca uma cópia. Pré-requisitos: stack de pé e terminal bash.

| Comando | O que valida |
|---|---|
| `bash scripts/simulate-deploy.sh dashboard` | Escopo seletivo: dashboard recria, hawkBit mantém o ID |
| `bash scripts/simulate-deploy.sh auto` | Detecção por diff contra `.deployed-sha` (plante um SHA antigo no arquivo para escolher o diff) |
| `bash scripts/simulate-deploy.sh none` | Caminho sem deploy: nenhum container alterado |
| `bash scripts/simulate-deploy.sh full` | Teardown clássico — derruba tudo localmente, usar com cuidado |

Saída esperada: linha `── escopo: <escopo>` seguida do `docker compose ps`; IDs de hawkBit/api impressos antes e depois devem coincidir em escopos seletivos. A detecção pura (sem executar nada) pode ser testada com `git diff --name-only A..B` alimentando a mesma função `classify` do workflow.

O que só roda em produção: botão `workflow_dispatch`, SG/SSH do runner e `git fetch` no server.

## Limitações conhecidas

- `.env` do server não entra no diff (fora do git) → mudanças de configuração
  exigem dispatch `full`.
- Escopos seletivos não aplicam migrations fora do boot da API (nenhuma migração
  manual é necessária hoje: `runStartupMigrations` cobre).
- `concurrency: deploy-production` serializa deploys; a detecção roda dentro do
  job serializado, então dois pushes seguidos diffam contra `.deployed-sha` já
  atualizado pelo primeiro.
