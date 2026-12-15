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
| `docs/**`, `tests/**`, `*.md`, `.gitignore`, `.env.example` | `none` | nenhum container alterado; `.deployed-sha` avança |
| Qualquer outro caminho (infra) | `full` | fluxo clássico: `down -v` + `system prune -a --volumes` + `up --build --force-recreate` |

**Múltiplas áreas no mesmo diff → `full`** (ex.: dashboard + api juntos).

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

## Limitações conhecidas

- `.env` do server não entra no diff (fora do git) → mudanças de configuração
  exigem dispatch `full`.
- Escopos seletivos não aplicam migrations fora do boot da API (nenhuma migração
  manual é necessária hoje: `runStartupMigrations` cobre).
- `concurrency: deploy-production` serializa deploys; a detecção roda dentro do
  job serializado, então dois pushes seguidos diffam contra `.deployed-sha` já
  atualizado pelo primeiro.
