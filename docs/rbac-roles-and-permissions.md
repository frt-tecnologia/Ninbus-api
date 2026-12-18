# RBAC — Cargos e Permissões por Empresa

Como o controle de acesso funciona para membros de empresa (API + apps clientes). Plano original: `docs/rbac-roles-and-permissions-plan.md`.

## Cargos (`company_role`)

| Valor | Nome | Resumo |
|---|---|---|
| `owner` | Titular | Dono da empresa: exclusão, transferência e tudo do Gestor |
| `manager` | Gestor | Controla membros, configurações, frota e releases |
| `operator` | Operador | Opera frota e rollouts; não gerencia acesso |
| `observer` | Observador | Somente leitura |

Nomes legados `admin`/`viewer` são aceitos na entrada (alias) e normalizados para `manager`/`observer` — APIs existentes não quebram. Migration 0025 renomeou o enum in-place.

## Capabilities

Chaves estáveis usadas pela API (`src/common/auth/capabilities.ts`):

`devices.read` · `devices.write` · `devices.delete` · `groups.manage` · `members.manage` · `rollouts.create` · `rollouts.abort` · `rollouts.delete` · `releases.publish` · `releases.delete` · `company.settings` · `company.delete` · `audit.read`

### Matriz padrão (fábrica)

Gerada de `ROLE_DEFAULTS` — o código é a fonte; atualize esta tabela junto.

| Capability | owner | manager | operator | observer |
|---|:-:|:-:|:-:|:-:|
| devices.read | ✓ | ✓ | ✓ | ✓ |
| devices.write | ✓ | ✓ | ✓ | · |
| devices.delete | ✓ | ✓ | · | · |
| groups.manage | ✓ | ✓ | ✓ | · |
| members.manage | ✓ | ✓ | · | · |
| rollouts.create | ✓ | ✓ | ✓ | · |
| rollouts.abort | ✓ | ✓ | ✓ | · |
| rollouts.delete | ✓ | ✓ | · | · |
| releases.publish | ✓ | ✓ | · | · |
| releases.delete | ✓ | ✓ | · | · |
| company.settings | ✓ | ✓ | · | · |
| company.delete | ✓ | · | · | · |
| audit.read | ✓ | ✓ | ✓ | ✓ |

## Overrides por empresa

Tabela `company_role_policies(company_id, role)` guarda um mapa `{capability: bool}` por cargo. Resolução: `merge(defaults[role], override[company][role])` — o override vence chave a chave; ausência de chave segue o padrão. Editável **somente por super admin** (console, aba **Permissões** da empresa).

## Uso na API

- **Toda rota de escrita empresa-escopada usa `requireCapability`** (macro em `auth-guard.ts`): resolve o membro, aplica o override da empresa e nega com 403. Assim, o que o super admin define na aba **Permissões** vale de fato.
- Leituras (GET) continuam com `companyRole: 'observer'` (basta ser membro).
- Super admin (`SUPER_ADMIN_EMAILS`) tem bypass: todas as capabilities.
- Ambas as macros exigem `:companyId` no path.

### Rotas → capability

| Ação | Rotas | Capability |
|---|---|---|
| Criar atualização / disparar firmware | `POST /deployments/`, `POST /devices/firmware/update` | `rollouts.create` |
| Enviar / editar artefato e suas categorias | `POST /artifacts/`, `PUT`/`PATCH /artifacts/:id`, `PATCH`/`DELETE /artifacts/:id/categories…` | `rollouts.create` |
| Cancelar atualização | `DELETE /deployments/:dsId` | `rollouts.abort` |
| Cancelar ação de um dispositivo | `DELETE /deployments/:dsId/targets/:t/actions/:a`, `DELETE /devices/:id/actions/:a` | `rollouts.abort` |
| Excluir atualização do histórico | `DELETE /deployments/:dsId?purge=true` | `rollouts.abort` **e** `rollouts.delete` |
| Registrar / editar / vincular dispositivo | `POST /devices/`, `PUT`/`PATCH /devices/:id`, `PUT /devices/:id/link`, `PUT /devices/:id/categories` | `devices.write` |
| Excluir dispositivo | `DELETE /devices/:id` | `devices.delete` |
| Grupos | `POST`/`PUT`/`DELETE /categories…`, membros do grupo | `groups.manage` |
| Excluir artefato | `DELETE /artifacts/:id` | `releases.delete` |
| Membros e convites pendentes | `/members…`, `DELETE /designations/:id` | `members.manage` |
| Editar empresa | `PUT /companies/:id` | `company.settings` |
| Excluir empresa | `DELETE /companies/:id` | `company.delete` |

Todas sob `/api/companies/:companyId`. Mudança de comportamento em relação ao modelo antigo (cargo mínimo fixo), com os padrões de fábrica: **cancelar atualização** e **excluir grupo** passaram de Gestor para Operador, como a matriz sempre previu. O resto manteve o mesmo cargo mínimo.

### Resposta 403

```json
{
  "error": "Forbidden",
  "code": "MISSING_CAPABILITY",
  "message": "Seu cargo (Operador) não permite excluir atualizações do histórico nesta empresa.",
  "capability": "rollouts.delete",
  "role": "operator",
  "requiredRole": "manager"
}
```

| `code` | Quando |
|---|---|
| `NOT_MEMBER` | o usuário não é membro da empresa |
| `COMPANY_SUSPENDED` | empresa suspensa; qualquer escrita é bloqueada |
| `MISSING_CAPABILITY` | cargo + overrides não dão a capability da rota |
| `ROLE_INSUFFICIENT` | rotas que ainda usam cargo mínimo (`companyRole`) |
| `SUPER_ADMIN_REQUIRED` | rotas de fábrica (`/api/admin/**`) |

`message` vem em pt-BR e pode ser mostrada como está. `error` e `message` existiam antes; os demais campos são acréscimo.

### Permissões do usuário logado

`GET /api/companies/:companyId/me/permissions` → `{ data: { role, roleLabel, superAdmin, permissions: string[], capabilities: [{ capability, allowed, action, defaultMinimumRole }] } }`, já com os overrides da empresa. Use para esconder ou desabilitar ações; o servidor continua checando cada chamada.

## Console (dashboard)

- Aba **Permissões** em Empresas → empresa: matriz 4×13 com tri-estado por célula (Padrão / Permitir sempre / Negar sempre) e badge de efeito efetivo.
- Endpoints (super admin): `GET/PUT /api/admin/companies/:id/role-policies`.
- Convites e mudança de cargo usam os mesmos nomes (`manager`, `observer`…).

## Apps externos (mobile)

Papel do usuário em `company_members.role`. Para saber o que ele pode fazer, chame `GET /api/companies/:companyId/me/permissions` ao trocar de empresa (os overrides só existem no servidor). Ao receber 403, mostre `message` ao usuário; nunca engula o erro. Não fixe cargos no app.
