# Semântica de cancelamento de deployment — rota `DELETE /deployments/:deploymentId`

**Status: decisão ratificada, implementação pendente.** Este documento é a fonte da
verdade da rota; a implementação deve segui-lo e atualizá-lo ao concluir.

## 1. Estado atual (o problema)

`DELETE /api/companies/:companyId/deployments/:deploymentId` (index.ts do módulo
deployments, role `manager`) executa `deleteDeployment()` (delete.ts):

1. Force-close das actions no hawkBit
2. Soft-delete do Distribution Set no hawkBit
3. **`db.delete(deployments)` — apaga o registro local (e o snapshot por-device junto)**
4. SSE `deployment.deleted` + audit `deployment.deleted`

O mobile usa esta rota como **cancelamento de atualização**. Como a rota destrói o
registro, o deployment cancelado some da lista da dashboard — sobrevive apenas o
entry de audit na tela de logs. A descrição do botão da dashboard ("Mantém o
histórico dos dispositivos") promete o comportamento correto; a implementação nunca
entregou.

## 2. Decisão ratificada

**Reutilizar a própria rota DELETE** — o contrato externo permanece idêntico para o
mobile (cliente congelado), e apenas a implementação troca de destruir → cancelar
preservando histórico.

| Elemento do contrato | Antes | Depois |
|---|---|---|
| Método + caminho | `DELETE /deployments/:deploymentId` | idêntico |
| Auth + role | cookie/Bearer + `manager` | idêntico |
| Params | `{companyId, deploymentId}` | idêntico |
| Resposta 200 | `{ message: '...' }` | mesma forma (texto "Deployment cancelled successfully") |
| 404 / 503 | ownership / hawkBit indisponível | idêntico |

## 3. Implementação (spec)

Em `delete.ts`, `deleteDeployment()` vira cancel-preserving:

- **Remove** `db.delete(deployments)` — a linha local permanece, é o que mantém o
  deployment na lista com status `canceled`.
- **Adiciona** congelamento de snapshot por target ANTES do force-close — a mesma
  lógica do cancel por-device (device-routes.ts): `freezeTargetAsInstalled` se o
  target terminou (STICKY), `freezeTargetAsCanceledIfNotInstalled` depois do
  `cancelAction(force)`. Extrair helper compartilhado entre os dois fluxos.
- **Mantém** force-close das actions + soft-delete do DS (libera targets para novo
  deploy; status da lista vira `canceled` pela branch `dsDeleted` do enrichment —
  determinístico, sem depender de race com as stats do hawkBit).
- **Troca** audit para `deployment.cancelled` (enum `activity_action` + migration
  ADD VALUE) e SSE para `deployment.cancelled` (consumido só pela dashboard; o
  mobile usa polling).

Dashboard (pode mudar — mobile é o único congelado):

- Botão "excluir atualização" → "cancelar atualização" com descrição honesta.
- `audit-labels.ts`: `'deployment.cancelled': 'Cancelou o deployment'`.
- `sse-client.ts`: `'deployment.cancelled' → ['deployments', 'devices', 'activity']`.

Lista e detalhe por-device já funcionam sem mudanças: `targetStatusSnapshot` mergeia
no `target-statuses` (devices instalados continuam "Instalado" — STICKY; os demais
"Cancelado" com a última etapa real) e o estado "Cancelado" já existe no donut/filtro.

## 4. Trade-offs ratificados

1. **Exclusão real deixa de existir via API** — deployments viram histórico
   permanente (alinhado à filosofia "audit never expires"). Limpeza física, se um
   dia necessária, será rota nova explícita.
2. Texto da mensagem de sucesso muda "deleted" → "cancelled" (cosmético).
3. Role permanece `manager` — diferente do `operator` do cancel por-device;
   inconsistência mantida de propósito para não alterar autorização do mobile.
4. Entradas históricas de audit `deployment.deleted` permanecem como estão; apenas
   as novas viram `deployment.cancelled`.

## 5. Validação

- 404 cross-company existente continua verde (ownership inalterado).
- Unit do cancel com hawkbit client mocked: ordem do freeze, sticky-installed,
  linha preservada.
- E2E no Docker local: criar deployment → cancelar → lista mostra "Cancelado" →
  detalhe mostra a etapa real de cada device.
- Gates: tsc / biome / build / test + convenções de audit (§5/6).
