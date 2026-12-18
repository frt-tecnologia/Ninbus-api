# ✉️ Mensagem para o time Flutter — novo envio enquanto o dispositivo aplica (409 `TARGET_BUSY`)

> **Encaminhar para o desenvolvedor Flutter.** Resumo do que mudou na criação de
> deployment e do que o app precisa tratar.

---

Olá! Mudamos o comportamento da API quando o usuário envia uma nova
atualização para um dispositivo que **ainda está aplicando** a anterior.

## Por que mudou

Antes, o novo envio cancelava à força a atualização em andamento. O Ninbus
terminava de aplicar no controlador, mas o servidor recusava a confirmação dele.
O dispositivo ficava minutos tentando confirmar sem buscar o deploy novo, e o
app mostrava **"Na Fila"** sem explicação.

## O que mudou na API

`POST /api/companies/:companyId/deployments` e
`POST /api/companies/:companyId/devices/firmware/update`:

- Se algum dispositivo estiver aplicando uma atualização, a API responde
  **409** e **não cria nada**:

  ```json
  {
    "error": "Conflict",
    "message": "O dispositivo 1AC1500103414FFF está aplicando uma atualização (ação #1110). Aguarde terminar ou reenvie com supersede=true para substituí-la.",
    "code": "TARGET_BUSY",
    "busyTargets": [
      { "targetId": "1AC1500103414FFF", "actionId": 1110, "status": "retrieved" }
    ]
  }
  ```

  (Na rota de firmware o corpo traz `error`, `message` e `code: "TARGET_BUSY"`,
  sem `busyTargets`.)

- Novo campo opcional no corpo: **`supersede: boolean`** (padrão `false`).
  Com `true`, a atualização em andamento é substituída (comportamento antigo).

- Um dispositivo que caiu no meio da aplicação não bloqueia para sempre: depois
  de 15 min sem atividade, o envio passa normalmente.

## O que o app precisa fazer

1. Ao receber **409 com `code == "TARGET_BUSY"`**, mostrar a `message` num
   diálogo (não como erro genérico), com duas ações:
   - **"Aguardar"**: fecha o diálogo. Normalmente a aplicação termina em 1 a 2 minutos.
   - **"Substituir mesmo assim"**: reenvia **o mesmo corpo** com `"supersede": true`.
2. Para quem ainda não atualizar: o app antigo vai receber o 409 e mostrar a
   mensagem de erro, sem criar o deploy. Basta aguardar e reenviar.
3. Cada item de `busyTargets` pode trazer `diagnostic` (por que o dispositivo
   está ocupado, ex.: `download_retry` tentativa 3). Mostre o motivo traduzido
   por `code`; catálogo em `docs/hawkbit-status-flow-mapping.md` §11. Um
   dispositivo que **informou** que espera o controlador não bloqueia mais o envio.
4. Para identificar o dispositivo na tela, use `busyTargets[].serialDisplay`
   (número de série nominal), nunca o `targetId` (ID interno do hawkBit).

Obrigado!
