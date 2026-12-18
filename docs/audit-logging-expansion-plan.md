# Plano: Expansão e Otimização de Logs de Auditoria (v3 — lapidação por relevância)

> **Status:** 📋 PLANO PARA AVALIAÇÃO — **NADA FOI IMPLEMENTADO AINDA.**
> **v2 → v3 (lapidação):** julgamento atômico de relevância por ação (com cortes),
> consolidação de 12 → 8 fases, otimizações de performance e escala de gravação.
> **v3 → v3.1 (acionais de campo):** investigações do boot storm de devices (nginx),
> loop de OOM do dashboard e **presença via SSE** (§10) — integradas às fases F1/F3/F5.
> Complementa `dashboard-observability-plan.md` (Fases A/B/C concluídas — infra existente).
> **Branch alvo (quando aprovado):** `feat/audit-logging-completion` (nova branch, commits convencionais, sem push).

---

## 0. Resumo executivo — o que a v3 muda em relação à v2

| Dimensão | v2 | v3 (lapidada) |
|---|---|---|
| Ações novas instrumentadas | 14 | **14** — cortadas as 2 de `description_changed` (v3) + presença SSE `sse_open`/`sse_close` (v3.1) |
| Valores novos de enum (0027) | 7 | **5** — 6 ações já têm valor no enum atual (só falta instrumentar) |
| Lacuna descoberta na lapidação | — | **`designation.created`** existe no enum, é contada no stats-service, mas **nunca é gravada** — instrumentada no v3 |
| Fases | 12 (A–L) | **8 (F1–F8)** — consolidadas por domínio vertical |
| Login na hot-path | await implícito | **fire-and-forget** (`void` + catch) — login nunca espera o log |
| Índices | b-tree padrão | **+ BRIN** por partição em `occurred_at` (append-only = ideal p/ BRIN) |
| Leitura de config | env apenas | inalterado (v2): **UI (DB) > .env bootstrap**, editável por super admin + senha |

Custo em escala (10k usuários / 100k devices) — inalterado e confirmado:
steady-state ≈ **3–4 GB limitado** (vs >6 GB/ano crescentes no modelo ingênuo).

---

## 1. Framework de julgamento — o filtro do que entra

Cada ação candidata é avaliada atomicamente contra **4 critérios de inclusão** e
**4 regras de rejeição**. Uma ação só entra se satisfizer ≥1 critério E violar nenhuma regra.

### Critérios de inclusão (R = relevância)

| # | Critério | Pergunta |
|---|---|---|
| R1 | Mutação de estado de domínio | Muda posse, vínculo, identificação, permissão ou ciclo de vida? |
| R2 | Irreversibilidade / alto impacto | É DELETE, provision, publish, deploy — ou afeta o campo (devices físicos)? |
| R3 | Segurança / acesso | É evento de autenticação, concessão ou revogação? |
| R4 | Auto-auditoria | O próprio sistema de auditoria mudou? (sem isso, apagar logs é invisível) |

### Regras de rejeição (N = ruído)

| # | Regra | Consequência |
|---|---|---|
| N1 | Reads/consultas **nunca** são logados | única exceção avaliada: `firmware.artifact_downloaded` (rastreio de distribuição) — borderline, ponto de decisão |
| N2 | Metadado cosmético (descrição) não é logado | **corta** `device.description_changed` e `artifact.description_changed` da v2 |
| N3 | Alta frequência + valor temporal decrescente → **tier barato** | login/logout vão para `auth_events` (particionada, 90d), nunca para o tier rico |
| N4 | Já capturado em fonte persistente equivalente → não duplicar | sessão Better Auth já grava IP/UA, mas expira em 7d < janela de investigação 90d → `auth_events` estende a janela (mantido por julgamento explícito) |

**Regra de ouro:** log é para responder "quem mudou o quê, quando, de onde" —
e nada mais. Consulta, texto descritivo e poluição de alta frequência ficam de fora.

---

## 2. Inventário completo julgado (o catálogo de 36 ações)

### 2.1 Já logados — 24 ações — TODOS MANTIDOS (verificado em código, `logActivity` em 17 arquivos de rota)

| # | Ação | Por que fica (1 linha) |
|---|---|---|
| 1 | `company.created` | Proveniência da empresa: quem fundou — base de toda a hierarquia |
| 2 | `company.updated` | Identificação/estado da empresa alterado por ator identificado |
| 3 | `company.deleted` | Exclusão irreversível — forense obrigatório |
| 4 | `company.suspended` | Congelamento operacional — bloqueia todos os usuários da empresa |
| 5 | `company.activated` | Reativação — par da suspensão, fecha a linha do tempo |
| 6 | `category.created` | Grupo criado por quem (requisito original de auditoria de grupos) |
| 7 | `category.updated` | Edição de grupo (nome/tipo) rastreada |
| 8 | `category.deleted` | Exclusão de grupo — devices perdem vínculo (destrutivo) |
| 9 | `member.added` | Concessão de acesso — quem convidou quem (segurança) |
| 10 | `member.role_changed` | Escalada/rebaixamento de permissão — crítico de segurança |
| 11 | `member.removed` | Revogação de acesso (segurança) |
| 12 | `designation.cancelled` | Convite revogado antes do aceite |
| 13 | `device.provisioned` | Vínculo hawkBit criado — nascimento operacional do device |
| 14 | `device.deprovisioned` | Desprovisionamento (destrutivo) |
| 15 | `device.category_changed` | Movimentação entre garagem/linha/região — o "movimentado" do pedido original |
| 16 | `deployment.created` | Quem disparou update para quais devices |
| 17 | `deployment.deleted` | Histórico de deployment apagado (destrutivo) |
| 18 | `artifact.uploaded` | Entrada de binário no sistema — proveniência da release |
| 19 | `artifact.deleted` | Binário excluído (destrutivo) |
| 20 | `firmware.published` | Release visível — gate de produção |
| 21 | `firmware.unpublished` | Release retirada de circulação |
| 22 | `firmware.deleted` | Exclusão de release (destrutivo) |
| 23 | `firmware.deploy_forced` | Ação administrativa drástica em campo |
| 24 | `firmware.artifact_downloaded` | ⚠ único "read" logado — rastreio de distribuição (quem baixou o quê); borderline, ponto de decisão §9.2 |

### 2.2 Novos — 14 ações — aprovados no julgamento v3/v3.1

| # | Ação | Por que entra (1 linha) | Enum |
|---|---|---|---|
| 25 | `device.claimed` | Adesão do device à empresa — mudança de posse | ✅ já existe |
| 26 | `device.unclaimed` | Remoção da empresa — desfaz vínculo (destrutivo leve) | ✅ já existe |
| 27 | `device.renamed` | Mudança de identificação `{from,to}` ≤255B | ✅ já existe |
| 28 | `device.linked` | Vínculo manual ao target hawkBit — infraestrutura de comunicação | 🆕 0027 |
| 29 | `designation.created` | Convite emitido (email + role) — **lacuna descoberta: existe no enum, é contada no stats, nunca é gravada** | ✅ já existe |
| 30 | `designation.claimed` | Aceite do convite no sign-up — fecha o ciclo do convite | ✅ já existe |
| 31 | `user.registered` | Criação de conta — proveniência de usuário na plataforma | 🆕 0027 |
| 32 | `artifact.renamed` | Renomeação de release `{from,to}` — releases são auditáveis | 🆕 0027 |
| 33 | `deployment.action_cancelled` | Cancelamento de ação de deployment em campo | 🆕 0027 |
| 34 | `settings.updated` | A própria mudança de retenção auditada — **sem isso, exclusão de logs é invisível** | 🆕 0027 |
| 35 | `login` | Evento de acesso — **tier barato `auth_events`**, particionada | 🆕 enum `auth_event` |
| 36 | `logout` | Fecho de sessão — tier barato idem | 🆕 enum `auth_event` |
| 37 | `sse_open` | Presença: usuário conectou ao SSE (quando) — coalescência 5 min (§10.3) | 🆕 enum `auth_event` |
| 38 | `sse_close` | Presença: desconectou — fecha a sessão de presença | 🆕 enum `auth_event` |

> 6 das 12 ações **já têm valor no enum** — o custo é só a instrumentação (sem migration).
> Distinção importante (descoberta na verificação): os campos `action: 'claimed'/'unclaimed'`
> em `devices/index.ts` são payloads **SSE**, não logs — a rota claim/unclaim hoje
> emite evento ao frontend mas **não grava nada** em `activity_log`.

### 2.3 Cortados da v2 — 2 ações — rejeitadas por N2

| Ação v2 | Por que cortada |
|---|---|
| `device.description_changed` | Metadado cosmético: muda texto descritivo, não estado de domínio; valor forense ~0; grava linha para responder nenhuma pergunta de auditoria |
| `artifact.description_changed` | Idem — descrição de release não é dado de auditoria |

**Nota honesta:** os cortes poupam **ruído e código**, não bytes — o volume dessas
ações seria irrelevante. Os bytes vêm do two-tier (login) e das partições (conexões),
que se mantêm. Se a mudança de descrição voltar a ser requisito explícito, o ponto
de decisão §9.1 reabre.

---

## 3. Arquitetura two-tier — escala de numerosidade

| | **Tier 1 — `activity_log`** | **Tier 2 — `auth_events`** (novo) |
|---|---|---|
| Conteúdo | Mutações de negócio (34 = 38 − login/logout/sse) | login / logout / presença SSE |
| Volume @10k users | ~centenas/dia (humano) | até ~30k/dia (maior fonte) |
| Valor temporal | Perpétuo (audit) | Decai — 90d cobre investigação |
| Linha | Rica (~200B, snapshots) | Ultra enxuta (~90B: FK, enum, inet, UA FK 4B) |
| Retenção | Editável na UI — default **eterna** | Editável na UI — default 90d, **DROP PARTITION O(1)** |
| Índices | b-tree (id, filtros existentes) | `(user_id, occurred_at DESC)` + **BRIN** por partição |

**Dicionário de User-Agent** (4B/evento vs 200–300B de texto) com cache in-memory — mantém.

### Matemática de armazenamento (10k usuários / 100k devices)

| Fonte | Modelo ingênuo | Plano v3 |
|---|---|---|
| login/logout (30k/d) | `activity_log` eterno: 2,7 GB/ano sem teto | `auth_events`: ~2,7 MB/d, teto 90d ≈ **243 MB** |
| UA por evento | 200–300B texto | **4B** (dicionário + cache) |
| `device_connections` (~300k/d) | DELETE batchado: bloat 2–3× | Partição mensal: DROP O(1), ~2–4 GB steady |
| Mutações novas (~100–300/d) | — | ~7–22 MB/**ano** — irrelevante, eterno |
| **Total steady-state** | >6 GB/ano crescendo | **≈3–4 GB limitado** |

---

## 4. Performance — hot path de gravação

1. **Mutações** (`logActivity`): `await` direto mantido — volume humano, racional já
   documentado no service ("no queue, no premature optimization"); best-effort com try/catch.
2. **Auth hooks** (`logAuthEvent`): **fire-and-forget** — `void logAuthEvent(...)` com
   `.catch` interno; login/logout **nunca** esperam a gravação do log.
3. **Sem fila/buffer**: pico realista ~50 inserts/s (onda matinal de login) — insert direto
   no Neon resolve com folga; queue seria otimização prematura (N4 aplicado a infra também).
4. **BRIN** por partição em `occurred_at` (append-only = caso ideal de BRIN, ~1% do tamanho
   de um b-tree equivalente para range scans de tempo).
5. **UA dict**: 1 SELECT + 1 INSERT por UA desconhecido; cache LRU in-memory resolve o
   steady-state em 0 queries.
6. **Partição futura** criada no boot + ciclo horário (`PARTITIONS_AHEAD=2`) — INSERT nunca
   falha por virada de mês.

---

## 5. Config runtime editável pela UI (mantém da v2 — requisito do usuário)

- Hierarquia: **row em `platform_settings` (UI) > default `.env` (bootstrap)** — padrão
  `hawkbit_polling_time` já aprovado em produção;
- Submenu discreto na página **`/audit`** (irmão do `PollingMenu`), visível só a super admin;
- **Reconfirmação de senha** no PUT (`verifyPassword` do Better Auth, sem sessão nova) +
  rate limit 5 tentativas/15 min + 401 antes de qualquer write;
- **Registry tipado**: setting novo = 1 entrada de registry (validação, label, env-bootstrap),
  zero migration, UI renderiza genericamente;
- Job de retenção **relê o valor efetivo a cada ciclo (≤1h)** — mudança via UI vale sem restart;
- A senha nunca é logada nem persistida (0 aparições em `activity_log`/pino).

Settings observáveis: `obs_auth_events_retention_days` (90 · 7–3650 · DROP PARTITION),
`obs_connections_retention_days` (90 · 7–3650 · DROP PARTITION),
`obs_activity_log_retention_days` (**0 = eterno** · 0–3650 · prune batchado watermark).

---

## 6. Fases consolidadas (12 → 8; cada fase = 1 commit convencional, testável isolada)

**Branch:** `feat/audit-logging-completion` a partir da main (sem push).

### F1 — Fundação de dados (0027)
- Migration: **5 valores novos de enum** (`device.linked`, `user.registered`, `artifact.renamed`,
  `deployment.action_cancelled`, `settings.updated`) + entidade `settings` + `user_agents`
  + `auth_events` particionada mensal + BRIN + partições iniciais.
- Enum `auth_event` = `login | logout | signup | sse_open | sse_close` (§10.3 — presença).
- Drizzle schema/exports + `auth-events-service.ts` (fire-and-forget, UA dict, cursor, heat).
- Env bootstrap nos 3 arquivos. Migration aplicada nos 3 DBs + verificação `pg_partitioned_table`.
- `feat(observability): add partitioned auth_events with BRIN and ua dictionary`
- ✅ Checkpoint: build limpo; login fictício cria 1 linha; latência do insert <5ms.

### F2 — Motor de settings runtime + endpoints com senha (vertical completo)
- `src/common/settings/runtime-settings.ts` (engine genérica registry-driven, cache TTL 30s,
  upsert com `updated_by`) + `observability/settings.ts` (3 keys, loga `settings.updated`).
- `GET/PUT /api/admin/settings/observability`: rate limit → `verifyPassword` → validação
  range → upsert → audit → estado novo. Schemas em `schemas.ts`, `t.Date()`.
- Job de retenção consome valor efetivo por ciclo: DROP PARTITION (auth_events) +
  prune batchado (activity_log, só se >0).
- `feat(settings): runtime observability retention engine and admin endpoints`
- ✅ Checkpoint: PUT senha errada 3× → 429; senha certa → row + audit row; setar 30d em teste → ciclo poda.

### F3 — Instrumentação de auth + presença SSE (login/logout/signup/designação)
- `databaseHooks.session.create.after` → `logAuthEvent('login')` fire-and-forget (IP/UA do
  objeto session); try/catch duplo — falha de log **jamais** bloqueia autenticação.
- `user.create.after` → `logActivity user.registered`.
- Rota `/sign-out` → resolve sessão antes → `logAuthEvent('logout')` (na rota, não no hook
  `session.delete`, para não gerar falsos logouts na limpeza de expiradas).
- `resolvePendingMembers()` → `designation.claimed` por company `{role}` (import dinâmico).
- **Presença SSE (§10.3):** rotas `/sse` gravam `sse_open`/`sse_close` em `auth_events`
  (com guarda de coalescência de 5 min por usuário — tempestade de reconexão não vira spam);
  `SseConnection` ganha `userId`/`email` (a rota já resolve e hoje descarta).
- `feat(auth): audit login, logout, signup, designation claims and sse presence`

### F4 — Lacunas de domínio (device/artifact/designation/deployment — 1 commit)
- `POST /devices` → `device.claimed`; `DELETE` → `device.unclaimed`; `PUT/PATCH` →
  `device.renamed` (`{from,to}`, SELECT prévio no `updateDevice` → retorna `{device, previous}`).
- `PUT /devices/:id/link` → `device.linked` `{hawkbitTargetId}`.
- Criação de designação → `designation.created` `{role}` (lacuna descoberta).
- `PATCH /artifacts/:id` → `artifact.renamed`; `DELETE .../actions/:actionId` →
  `deployment.action_cancelled` `{targetId,actionId}` só no sucesso.
- `feat(audit): instrument device, artifact, designation and deployment gaps`

### F5 — Superfície de leitura
- `GET /api/admin/auth-events` (superAdmin; userId/from/to/before/limit/view=heat).
- `GET /api/admin/users/:userId/sessions` — sessões vivas do Better Auth (dado já existente,
  custo zero, resolve o "já tem mas não exibido").
- **`GET /api/admin/presence`** — quem está conectado AGORA (deriva do Map in-memory do
  sseEmitter: user, email, companies, since, nº conexões — §10.3; zero storage).
- `feat(observability): expose auth events, live sessions and presence endpoints`

### F6 — UI: submenu de retenção (dashboard)
- `lib/api/settings.ts` + `retention-settings-menu.tsx` na página `/audit` (irmão do
  PollingMenu, componentes Arc, render registry-driven genérico, states loading/empty/error).
- Dialog de confirmação com senha (focus trap, ESC, aria; erros mapeados 401/429/400).
- Feedback: estado efetivo + fonte (override vs default) + "vigora no próximo ciclo (≤1h)".
- `feat(dashboard): retention settings submenu with password confirmation`
- ✅ Checkpoint: drill no browser — editar retenção → senha → row no feed + persistido após reload.

### F7 — `device_connections` → partições nativas (0028)
- Migration (rename → create partitioned PK `(id, occurred_at)` → INSERT SELECT → drop → rename);
  PG ≥ 12 validado.
- `retention.ts`: DROP PARTITION substitui DELETE batchado (fallback compat se não particionada).
- `perf(observability): convert device_connections to native monthly partitions`

### F8 — Padronização retro + docs + QA final
- `getAuditIp(request)` em `common` + aplicação nos call sites novos + retrofit nos existentes.
- `docs/audit-logging-conventions.md` (contrato + framework de julgamento §1 + regras do registry).
- Gates: `tsc --noEmit` + `biome check` + `bun build` + `next build` + `bun test` completo
  (594+ verdes + ~35 novos).
- Drill docker documentado: login/logout em auth-events · claim→rename→unclaim · designação
  no sign-up · mudança de retenção via UI com senha · partição dropada (retrodatar 1) · sessões vivas.
- `chore(observability): standardize audit ip capture` + `docs(observability): conventions and drill`

---

## 7. Contrato de padronização (a gravar em `audit-logging-conventions.md`)

1. **Um helper por tier** — `logActivity()` (mutações) / `logAuthEvent()` (auth, fire-and-forget). Rotas nunca fazem `db.insert` direto.
2. **Naming** — ação = `<entity>.<verbo_passado>`; enum é a fonte única de ações válidas.
3. **Best-effort sagrado** — falha de log nunca quebra a mutação; hooks de auth têm proteção dupla.
4. **Framework de julgamento antes de add value de enum** — nova ação precisa satisfazer R1–R4 e não violar N1–N4 (§1).
5. **Snapshots** — `actorEmail` + `entityLabel` sempre; conteúdo de entidade nunca; `{from,to}` só para nomes.
6. **Metadata = whitelist** — `{from,to}` · `{serialNumber}` · `{role}` · `{count}` · `{version,type}` · `{targetId,actionId}` · `{hawkbitTargetId}` · `{key,from,to}`.
7. **IP** — sempre via `getAuditIp(request)` (último hop do `x-forwarded-for`).
8. **Semântica de null** — `actorUserId: null` = sistema; `companyId: null` = platform-level.
9. **Append-only absoluto** — jamais UPDATE em tabela de log.
10. **Retenção por classe, runtime-editável** — UI (`platform_settings`) > `.env` bootstrap; defaults: `activity_log` eterno · `auth_events` 90d · `device_connections` 90d. Mudança é auditada (`settings.updated`).
11. **Leitura** — endpoints superAdmin-only, agregação server-side, cursor backwards, schemas em `schemas.ts` com `t.Date()`.

---

## 8. Riscos & mitigações (resumido — base v2 confirmada)

| Risco | Mitigação |
|---|---|
| Brute-force na reconfirmação de senha | Rate limit 429 + hash nunca logado + 401 antes de qualquer write |
| Hook auth lento/erro quebra login | Fire-and-forget + try/catch duplo + teste com spy forçando falha |
| `ALTER TYPE ADD VALUE` em transação | PG 12+ (valor não usado na mesma migration); validar versão (F1) |
| FK em tabela particionada | PG 12+; verificação explícita (F7); legado → adiar com gatilho |
| Falsos logouts na limpeza de sessões | Logout instrumentado na ROTA, não no hook `session.delete` |
| Virada de mês sem partição | `createFuturePartitions()` no boot + ciclo horário + `PARTITIONS_AHEAD=2` |
| Sign-up gera `user.registered` + `login` | Documentado como correto (sign-up abre sessão real) |
| Mudança de retenção "não aplicou na hora" | Job relê por ciclo (≤1h); expectativa comunicada na UI |
| Exclusão indevida de audit | Default eterno; UI avisa; exclusão é auditada (`updated_by`) |
| Testes não determinísticos | Testes usam env-default (sem rows); teardown limpa overrides |

---

## 9. Pontos de decisão — julgados na lapidação, aguardando ratificação

1. **Cortes das 2 `description_changed`** (N2: metadado cosmético) — *julgado: cortar*.
2. **`firmware.artifact_downloaded`** — único read logado; manter para rastreio de
   distribuição de firmware ou cortar por N1 estrito? — *julgado: manter (valor de
   proveniência de binário distribuído; volume humano baixo)*.
3. **Login/logout em tier barato 90d** (two-tier) — *julgado: manter (a única resposta
   real ao volume de numerosidade)*.
4. **F7 partições de `device_connections`: agora ou com gatilho** — *julgado: agora,
   tabelas jovens = conversão barata*.
5. **Acionais v3.1 (§10):** diagnóstico-first do boot de 5 devices (1 captura nginx —
   §10.1), `NODE_OPTIONS` + mem 768M no dashboard (§10.2), presença SSE em `auth_events`
   (§10.3) — *julgado: executar.*

> Ratificado → crio a branch `feat/audit-logging-completion` e executo F1–F8 com
> checkpoint ao final de cada fase, **sem push**, conforme o processo do projeto.

---

## 10. Acionais v3.1 — investigações de campo (evidência em código)

### 10.1 🔌 Devices que não conectam ao ligar juntos — boot de 5, não 40

**Correção honesta (v3.1.1):** a teoria anterior (burst da zona umbrella estourando) NÃO
se sustenta para 5 devices — 5 × ~6 req ≈ 30 requests, longe do burst de 200 da `ddi_ip`.
**Retratada.** Reanálise com o número correto + leitura do fluxo real (downloads de
artefato vão por **CloudFront** — `docs/hawkbit-status-flow-mapping.md` — nunca pelo
nginx) produz novos rankings.

**Fatos estruturais verificados (mudam o quadro):**

1. **Polling em produção = 5 segundos** (`.env:82` `HAWKBIT_POLLING_TIME=00:00:05`;
   o `.env.example` padrão é 5 min com floor 30s) → 12 req/min por device;
2. **Veredito "online" = hawkBit `pollStatus.overdue`** (`sync-core.ts:120` —
   conectado = existe `lastRequestAt` E não overdue). Com polling de 5s,
   **UM ciclo perdido = offline** — janela sem nenhuma tolerância a jitter;
3. Connection Pass espelha a cada 30s (sync interval) → device online aparece em ≤30s;
4. Zona por-device (30 r/m, burst 10) só vê poll/configData/deploymentBase/feedback —
   **todos com controllerId na URI** → bucket individual correto; downloads não passam
   por ela (CloudFront). Umbrella: 5 × 12 r/m = 60 r/m = 5% do teto. **Não é o nginx.**

**Hipóteses ranqueadas — discrimináveis por 1 captura:**

| # | Hipótese | Por que 5 juntos e 1 só funciona | Prob. |
|---|---|---|---|
| H1 | WiFi/DHCP/DNS em rajada — contention no AP estica a associação; firmware desiste ou demora a 1º poll | 5 rádios escaneando juntos esticam a janela de associação | alta |
| H2 | Deployment pendente no boot: download CloudFront + install + **reboot** (firmware-ninbus exige) — offline durante TODO o processo; 5 downloads simultâneos no uplink | sozinho o download é rápido; 5 juntos saturam o link | alta |
| H3 | Veredito overdue de 5s sem tolerância: 1 ciclo perdido (jitter) = offline → flapping | janela apertada amplifica qualquer atraso | média |
| H4 | 429 + Retry-After=30 de qualquer pico → 30s sem poll → overdue → offline até próximo ciclo | idem | baixa-média |
| H5 | TargetToken 401 (token errado no device) — permanente, não depende de simultaneidade | só aparece quando o device liga | baixa |

**A ação nº 1 é DIAGNÓSTICO (não fix às cegas) — durante um boot de 5 devices:**

```bash
docker logs -f --since 1m ninbus-nginx 2>&1 | grep "controller/v1"
```

Árvore de decisão da captura (access log mostra IP, método, URI, status):

- **Request NUNCA chega do device X** → problema ANTES do servidor (H1/H2-rede) →
  firmware/rede, nada no server;
- **Chega 429** → zona nginx → ajustar burst da zona implicada;
- **Chega 401** → token (H5) → reprovisionar o device;
- **Chega 200 mas dashboard offline** → veredito (H3) → pollingTime 5s → 15/30s ou grace;
- **Chega 5xx** → hawkBit → log do container hawkbit.

Captura paralela: `docker logs -f --since 1m ninbus-api 2>&1 | grep CONN-PASS`

**Ações pós-diagnóstico (branch `fix/device-boot-diagnosis`):**

| # | Ação | Gatilho | Esforço |
|---|---|---|---|
| A1 | Captura nginx durante o boot de 5 (comando acima) — colar resultado | sempre | 5 min |
| A2 | pollingTime 5s → 15–30s (PollingMenu) OU discutir grace no veredito | captura: 200 mas offline | 10 min |
| A3 | Subir burst da zona implicada + firmware honra `Retry-After` | captura: 429 | 20 min |
| A4 | Firmware LDX2: **stagger aleatório 0–30s antes do 1º poll** (dessincroniza o boot storm de vez) + tratar offline-durante-install como esperado | captura: nada chega / deploy pendente | firmware |
| A5 | Access log permanente com `$limit_req_status` no vhost DDI | sempre | 15 min |

### 10.2 🧠 Dashboard trava (452M/512M, uptime -1s = loop de OOMKill)

**Achado:** o ctop mostra `uptime -1s` (container acabou de reiniciar) + 452M/512M — o
padrão clássico de **loop de OOM**: heap cresce → cgroup mata em 512M → docker reinicia
(`restart: unless-stopped`) → frio → cresce de novo. Três causas combinadas:

1. **V8 não sabe que vive num cgroup de 512M** — não existe `NODE_OPTIONS` em lugar
   nenhum (verificado: compose, Dockerfile, package.json). O limite default de heap do V8
   em Node 64-bit é ~4 GB: o GC coleta TARDE demais — o processo cruza 512M e o kernel
   mata antes de qualquer coleta agressiva;
2. **CPU cap 0.5** (`docker-compose.yml:309`) — GC é faminto de CPU; com meio core para
   RSC + proxy fetch + passthrough de SSE, o GC atrasa sob rajada e o heap incha;
3. **Crescimento real a perfilar (não confirmado por código):** cada aba aberta mantém 1
   fetch longoprazo no proxy (SSE passthrough — 50 conexões ativas vistas no log); sockets
   undici acumulam sob timeouts; next/image é uso baixo (só páginas de auth).

**Ações (branch dedicada `fix/dashboard-oom` — degrau imediato primeiro):**

| # | Ação | Efeito | Esforço |
|---|---|---|---|
| B1 | **Confirmar OOM no servidor:** `docker inspect ninbus-dashboard --format '{{.State.OOMKilled}} {{.RestartCount}}'` | prova a causa (executar AGORA, 1 comando) | 1 min |
| B2 | `NODE_OPTIONS=--max-old-space-size=384` no compose + `DASHBOARD_MEM_LIMIT=768m` (com a RAM nova) | V8 coleta ANTES do kill; loop morre | 15 min |
| B3 | Sonda de memória: rota `/console/api/debug/memory` (super admin) com `process.memoryUsage()` | observa crescimento em horas/dias | 30 min |
| B4 | Se crescer após B2: heap snapshot (`--heap-prof`/`--inspect` temporário) → dominador | identifica leak real | 2–4 h |
| B5 | Opcional pós-upgrade de RAM: `cpus: 1.0` | GC não atrasa sob rajada | 5 min |

> B2 destrava o dashboard na hora (mais RAM sozinha **não** conserta leak — só atrasa o kill).

### 10.3 👤 Presença via SSE — "quando conectou e se está conectado"

**Julgamento (responde ao pedido):** SSE-open **não é login** — a sessão existe dias antes
da aba abrir, múltiplas abas = múltiplos SSE, blip de rede = tempestade de reconexões.
Portanto o **login continua vindo do hook `session.create`** (fonte única de verdade).
MAS o sinal de SSE dá exatamente o que foi pedido: **presença** — quem está online agora,
quando conectou. Hoje a rota `/sse` resolve `user.email`, usa em 1 linha de log e
**descarta** a identidade (`SseConnection` guarda só companyId + connectedAt).

**Ações (integradas às fases do plano — sem branch extra):**

| # | Ação | Onde | Efeito |
|---|---|---|---|
| C1 | `SseConnection` ganha `userId`+`email` (rota já resolve) | F3 | zero query extra |
| C2 | `sse_open`/`sse_close` → `auth_events` (coalescência 5 min/usuário) | F3 | histórico de presença no tier barato |
| C3 | `GET /api/admin/presence` do Map in-memory (user, email, companies, since, conns) | F5 | "quem está online AGORA" — zero storage |
| C4 | Retenção default de `auth_events`: 90 → 60d (volume agora ≈ login + presença) | F1/F2 | teto ≈ 300 MB, DROP PARTITION |

**Inventário atualizado:** ações 37 (`sse_open`) e 38 (`sse_close`) entram no catálogo §2.2.
