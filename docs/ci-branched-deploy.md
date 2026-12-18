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
| `src/**`, `drizzle/**`, `Dockerfile`, `.dockerignore`, `package.json`, `bun.lock*`, `tsconfig*.json`, `bunfig.toml` | `api` | build + `up -d --no-deps api`; migrations Drizzle aplicadas no boot |
| `docker/hawkbit/**` | `hawkbit` | build + `up -d --no-deps hawkbit` (~3 min de DDI indisponível; API responde 503 protegida) |
| `docker/nginx/**` | `nginx` | build + `up -d --no-deps nginx` (blip de segundos no proxy) |
| `docs/**`, `tests/**`, `*.md`, `.gitignore`, `.env.example`, `.github/**`, `.pi/**`, `.harness/**`, `scripts/**`, `biome.json` | `none` | nenhum container alterado; `.deployed-sha` avança (o workflow roda do checkout do runner, não da cópia do server) |
| Qualquer outro caminho (infra, ex.: `docker-compose.yml`) | `full` | `down` + `system prune -a` + `up --build --force-recreate`; **volumes preservados** |

**Múltiplas áreas no mesmo diff → só os serviços tocados** (ex.: dashboard + api → `build api dashboard` + `up -d --no-deps api dashboard`; o hawkBit fica intocado). `full` só quando um arquivo de infra muda.

## Botão manual (workflow_dispatch)

Input `escopo` na tela "Run workflow": `auto` (padrão, detecção por diff), `full`, ou
um ou mais serviços separados por vírgula (`api`, `dashboard`, `hawkbit`, `nginx`, ex.: `api,dashboard`). Valor inválido aborta o deploy. Caso típico do `full` manual:
`.env` editado direto no server (fora do git, invisível ao diff).

Dispatch só deploya quando disparado de `release/hawkbit-api`; de outra branch roda
apenas lint + testes.

## Prune

- Escopos seletivos: `docker image prune -f` (apenas dangling) — preserva o cache
  de build do hawkBit, o mais caro de reconstruir.
- `full`: `docker system prune -a -f` — imagens e cache, **sem** `--volumes`; o `down` também não usa `-v`. Os artefatos ficam no S3, mas nada no deploy precisa apagar estado.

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
