# hawkBit DDI Status Flow Mapping

## 1. Device Feedback via DDI

The device sends feedback to hawkBit via DDI:

```
POST /{tenant}/controller/v1/{controllerId}/deploymentBase/{actionId}/feedback?exec={0|1}
```

**`?exec=` rule:**
- `0` = download phase
- `1` = install/finalization phase

## 2. Feedback Fields

| Field | Values | Description |
|-------|--------|-------------|
| `execution` | `proceeding`, `canceled`, `scheduled`, `rejected`, `closed`, `downloaded` | Current execution state |
| `result.finished` | `none`, `success`, `failure` | Completion result |

## 3. hawkBit Action Status Types

hawkBit stores feedback as action status entries with these types:

`retrieved` | `running` | `download` | `downloaded` | `finished` | `error` | `warning` | `canceled` | `canceling` | `cancel_rejected` | `scheduled` | `wait_for_confirmation`

## 4. Complete Mapping Table (DDI → API → Frontend)

| execution | result.finished | ?exec= | hawkBit type | API phase | Status UI |
|-----------|----------------|--------|--------------|-----------|-----------|
| `proceeding` | `none` | 0 | running | downloading | Downloading |
| `download` | `none` | 0 | download | downloading | Downloading (regex `downloading (\d+)%`) |
| `downloaded` | `none` | 0 | downloaded | downloaded | Downloaded |
| `proceeding` | `none` | 1 | running | installing | Installing |
| `closed` | `success` | 1 | finished | installed | Installed |
| `closed` | `failure` | 1 | error | error | Error |
| (no feedback) | -- | -- | retrieved | pending | Pending |
| (server-side) | -- | -- | running | assigned | Assigned |

## 5. Lifecycle Timeline (Typical Happy Path)

```
assigned → pending → downloading → downloaded → installing → installed
```

With progress details during download:

```
assigned
  └─ running "Assignment initiated by admin"
pending
  └─ retrieved "Target retrieved update action"
downloading
  ├─ download "downloading artifact"
  ├─ running "downloading 25%"
  ├─ running "downloading 50%"
  ├─ running "downloading 75%"
  └─ (or download with regex: downloading (\d+)%)
downloaded
  └─ downloaded "download complete"
installing
  ├─ running "deployment started"
  ├─ running "processing artifact"
  └─ running "installing NFX to controller"
installed
  └─ finished "installed successfully"
```

## 5b. Firmware-Ninbus Self-Update Lifecycle (STM32F407 — has REBOOT)

Unlike NFX/controller, updating the Ninbus's own firmware reboots the device so
the bootloader can flash `0x08008000`. The sequence adds a **`rebooting`** phase
between `installing` and `installed`. The UI must treat the R9→R10 gap
(~15–40 s) as "reiniciando / aplicando", never as a stall.

```
assigned → pending → downloading → downloaded → installing → rebooting ──► REBOOT ──► installed | error
```

| # | execution | result.finished | ?exec= | hawkBit type | message                                  | API phase  |
|---|-----------|----------------|--------|--------------|------------------------------------------|------------|
| R3 | proceeding | none | 0 | running  | "deployment started"                       | installing |
| R4 | download   | none | 0 | download | "downloading artifact"                     | downloading|
| R5a-d | proceeding | none | 0 | running | "downloading 25%"/50%/75%/100%         | downloading|
| R6 | downloaded | none | 0 | downloaded | "download complete"                       | downloaded |
| R7 | proceeding | none | 1 | running  | "processing artifact"                      | installing |
| R8 | proceeding | none | 1 | running  | "staging firmware to NAND"                 | installing |
| R9 | proceeding | none | 1 | running  | "firmware staged, rebooting to apply"      | **rebooting** |
| —  | REBOOT     | —    | — | —        | (reset → bootloader → flash → boot)        | rebooting  |
| R10a | closed   | success | 1 | finished | "firmware installed successfully"      | installed  |
| R10b | closed   | failure | 1 | error    | "firmware was not applied by bootloader"| error      |

### Reboot gap (R9 → R10)

During reboot the device sends no feedback, so the **last entry stays R9** for
~15–40 s (reset + boot + WiFi reconnect). The sync engine keeps emitting
`device.action.status` with `phase: 'rebooting'` and `progress: null`; the
device simply reappears with `finished` (success) or `error` (failure). The
backend does NOT time this out as a failure — it waits for the post-reboot poll.

### Why `closed+success` is trustworthy (R10a)

`finished` only arrives after the bootloader verified the new application's
CRC16 at offset 1047 and jumped to it. So `phase: 'installed'` for a
firmware-ninbus deployment **guarantees** the firmware is truly running. If the
bootloader rejected the image, the device boots the OLD app and reports
`closed+failure` (`phase: 'error'`, "firmware was not applied by bootloader").

### Firmware-ninbus failure messages (all closed+failure → `error`)

- "download failed"
- "artifact processing failed"
- "firmware CRC invalid"
- "firmware staging failed"
- "firmware was not applied by bootloader"
- "unknown artifact type"

## 6. Error Paths

| Scenario | hawkBit type | API phase | UI Status |
|----------|-------------|-----------|-----------|
| Download failed | error | error | Error |
| Install failed | error | error | Error |
| Cancel requested | canceling | canceled | Canceling |
| Cancel confirmed | canceled | canceled | Canceled |
| Cancel rejected | cancel_rejected | error | Error |

### 6b. New deployment over an action in flight (409 `TARGET_BUSY`)

Creating a deployment force-closes the targets' active actions before the
new DS is assigned. If the device is **executing** that action (e.g. writing
an NFX configuration to the controller over CAN, ~30 s) the close kills it
under the device: the device finishes the apply, its `closed` feedback is
rejected by hawkBit (action no longer active) and, until the firmware fix,
the device kept retrying that `closed` instead of polling, so the new
deployment showed **"Na Fila" for minutes**.

Guard: `src/modules/deployments/in-flight.ts`, run by
`deploySoftwareModuleToTargets()` **before** the DS is created.

| Active update action | Device activity | Result |
|---|---|---|
| `running` / `scheduled` / `wait_for_confirmation`, no retrieved/download/downloaded in history | (never picked up) | replaced freely |
| picked up (any other status, or that history) | last server-side activity ≤ `DEPLOY_INFLIGHT_STALE_MS` (default 15 min) | **409 `TARGET_BUSY`** + `busyTargets` |
| picked up | older than the window (device went offline mid-apply) | replaced freely |
| picked up, device **reported** `waiting for controller: …` (diagnostic `waiting_controller`, `source: device`) | any | replaced freely — no CAN write in flight and that firmware re-checks the action before writing |
| picked up, controller wait only **inferred** (older firmware) | ≤ window | **409** (older firmware has no re-check) |
| `canceling`, inactive or `cancel` type | — | ignored |

Each `busyTargets[]` entry may carry a `diagnostic` (§11) so the client can say
WHY a device is busy (e.g. `download_retry`, attempt 3).

> **hawkBit dedupes `retrieved`:** a new `retrieved` entry is only recorded when
> the previous entry is not `retrieved`. A device that waits silently (no
> feedback) therefore leaves ONE `retrieved` and its activity goes stale; a
> device that re-downloads writes `download` + `retrieved` on every attempt and
> stays "recent" — that is why download loops kept returning 409.

- Activity time = status `reportedAt` and action `lastModifiedAt` (server
  clocks). The status `timestamp` is device-provided (Ninbus: uptime-relative
  1970 times) and is never used.
- hawkBit unreachable for a target → the guard fails open for that target.
- `supersede: true` in the request body (`POST /deployments`,
  `POST /devices/firmware/update`) replaces in-flight actions anyway; the
  `deployment.created` audit records `supersededActions`.
- The super-admin forced push (`POST /api/admin/firmware/deploy`) always
  supersedes.

## 7. API Phase Values

The API returns a `phase` field in deployment status responses. Valid values:

| Phase | Meaning | UI Label |
|-------|---------|----------|
| `assigned` | DS assigned, target hasn't polled yet | Assigned |
| `pending` | Target polled (retrieved), device hasn't sent feedback | Pending |
| `downloading` | Device is downloading artifact | Downloading |
| `downloaded` | Download complete, waiting to install | Downloaded |
| `installing` | Device is installing artifact | Installing |
| `rebooting` | Firmware staged; device rebooting so the bootloader can flash (firmware-ninbus only) | Reiniciando |
| `installed` | Installation completed successfully | Installed |
| `error` | Installation or download failed | Error |
| `canceled` | Deployment was canceled | Canceled |
| `unknown` | Status could not be determined | Unknown |

## 8. Deployment-Level Status (Aggregated)

Computed from hawkBit action statistics (counts per status type):

| Condition | Status |
|-----------|--------|
| All targets `finished` | `completed` |
| Any `error`/`warning` **and** some target still `retrieved`/`download`/`downloaded`/`running`/`scheduled` | `in_progress` (partial failures in `statistics.failed`) |
| Any `error`/`warning` and nothing left running | `failed` |
| Any `retrieved`, `download`, `downloaded` | `in_progress` |
| All `running` or `scheduled` | `pending` |
| All `canceled` or `canceling` | `canceled` |
| No targets assigned | `no_targets` |

## 9. Relevant API Endpoints

| Endpoint | Description |
|----------|-------------|
| `GET /api/companies/:companyId/deployments/:id/target-statuses` | All targets with phase + progress |
| `GET /api/companies/:companyId/deployments/:id/targets/:targetId/status-trail` | Full timeline per target |
| `GET /api/companies/:companyId/deployments/:id/statistics` | Aggregated statistics |
| `GET /api/companies/:companyId/deployments/:id/targets/:targetId/actions/:actionId/status` | Raw hawkBit action status history |

## 10. Type Registration & Packaging (how the backend differentiates deployments)

The three artifact types are **fully independent** at every layer. There is no
shared DS type; each type has its own Software Module Type AND Distribution Set
Type, so a firmware-ninbus DS can only ever contain firmware-ninbus modules.

| artifact.info `type` (case-sensitive) | SM type key | DS type key | canonical data member | destination |
|--------------------------------------|-------------|-------------|-----------------------|-------------|
| `firmware-ninbus` | `firmware-ninbus` | `ninbus-firmware-ninbus` | `data/firmware.npm` (signed manifest + image) | STM32 flash via bootloader |
| `firmware-controller` | `firmware-controller` | `ninbus-firmware-controller` | `data/controller.fir` | LightDot via CAN |
| `configuration-nfx` | `configuration-nfx` | `ninbus-configuration-nfx` | `data/config.frz` | LightDot NAND via CAN |

- On `POST /artifacts`, `getOrCreateSoftwareModuleType(type)` creates the SM
  type (key = the type string) if missing, then the SM is created with that type.
- On `POST /deployments`, `getOrCreateDistributionSetType(type)` creates the DS
  type (`ninbus-<type>`) if missing and assigns the matching SM type as
  **mandatory**, then the DS is created with `type: dsTypeKey`.
- The device does **not** read the DS/SM type from hawkBit. It identifies the
  update path solely from `artifact.info` (`type "<type>"`) inside the `.tar`
  — the **canonical v4 format** (tools/ota_pack.py, repo Ninbus-v4) — and
  branches in its install switch-case. `tar-validator.ts` enforces the exact
  structure server-side; `tar-packager.ts` emits it for controller/NFX.

### Tar packaging (canonical v4 — generated by tools/ota_pack.py, repo Ninbus-v4)

GOLDEN RULE: the device NEVER accepts raw .bin/.hex/.elf — only the signed
canonical TAR below. Anything else is rejected with closed+failure
("REJEITADO: manifesto sem magic NPM" — deployment 657).

```
update-app.tar        ← USTAR, mtime=0, deterministic (NOT .tar.gz)
├── artifact.info          → 'type "firmware-ninbus"'  (first member)
└── data/firmware.npm      → 128 B signed NPM manifest (magic NPM,
                          SHA-256(image‖counter‖size), ECDSA P-256 DER 8–72 B,
                          padding 0xFF) + image ≤ 192 KiB
```

The server NEVER signs: firmware-ninbus releases must arrive as the
ota_pack.py-generated `.tar` (validated by `src/modules/firmware/tar-validator.ts`
and stored VERBATIM); raw .bin uploads are rejected with 400 INVALID_EXTENSION.
firmware-controller also accepts a raw `.fir` (packaged server-side into the
canonical format by `tar-packager.ts`).

### ⚠️ firmware-ninbus payload = post-CalcCRC `wifi3.fir`

The backend is NOT in the device download path. It uploads the tar to hawkBit
ONCE via the Management API; hawkBit's S3 extension stores it in the
`ninbus-artifacts` bucket, and the device later downloads it from CloudFront.
Nothing in that chain (upload → hawkBit → S3 → CloudFront → device) runs
`CalcCRC.exe` or modifies a single byte. So the `.fir` placed in `payload.bin`
MUST already be the post-CalcCRC image with the bootloader CRC16 at offset 1047
(read by the STM32 as `*(U16*)(0x08008000 + 1047)`). Uploading a raw pre-CRC
`.fir`, `.hex`, or `.axf` makes the bootloader reject the image. NOTE: the
rejection is NOT silent — the bootloader discards the staging BEFORE
programming anything (app intact), boots the OLD app, and the old app reports
`closed failure "firmware was not applied by bootloader"` on its next DDI
cycle, so hawkBit/the dashboard show a visible ERROR (never a false success).

### Delivery via CloudFront — IDENTICAL to NFX (no new CDN config)

firmware-ninbus reuses the exact same CDN path as configuration-nfx and
firmware-controller. There is **no per-type CDN configuration**: the
`CdnArtifactUrlResolver` (a hawkBit-side Java extension) builds the download
URL from `tenant + "/" + sha1`, which is type-agnostic. As soon as a
firmware-ninbus tar is uploaded, it lands in the same S3 bucket
(`ninbus-artifacts`) and is served by the same CloudFront distribution.

```
Device download flow (same for all 3 types):
  STM32 → hawkBit DDI (poll) → deploymentBase w/ URL
        http://dxxx.cloudfront.net/DEFAULT/{sha1}?Signature=...&Key-Pair-Id=...
  STM32 → CloudFront (HTTP :80) → S3 (HTTPS via OAC) → tar bytes
  STM32 → hawkBit DDI (feedback)
```

Each uploaded firmware gets a unique SHA1, so CloudFront caches it under a new
key with no collision or invalidation needed. The device follows the
CloudFront URL transparently — it does not know or care that the bytes are
firmware-ninbus vs NFX.

## 11. OTA diagnostics — why a device is stuck or failed (catalog for clients)

Pure module `src/common/types/ota-diagnostics.ts`. Returned as the optional
`diagnostic` object on `GET …/deployments/:id/target-statuses` (`data[].action.diagnostic`),
on the single trail (`data.diagnostic`) and on 409 `busyTargets[].diagnostic`.
When present, `action.message` is its pt-BR text (fallback only — **clients
localize `code` + `reason`**). Absent field = nothing to explain.

| Field | Meaning |
|---|---|
| `code` | one of the codes below (stable) |
| `source` | `device` = the firmware reported it (Ninbus-v4 ADR 0022 contract); `inferred` = deduced from the status history |
| `reason` | `waiting_controller`: `not_detected` · `connect_failed` · `bench_mode`. `staging_failed`: `format` · `open` · `reopen` · `write` · `close` · `init` · `finish` · `invalid` |
| `attempt` | attempt number (retry) or attempts spent (exhausted) |
| `errorCode` | device error code (negative errno, e.g. `-116` = timeout) |
| `bytesReceived` / `bytesTotal` | where the previous download stopped |
| `since` | server time (ms) when the condition was seen |
| `statusEntries` / `quotaNear` | hawkBit status entries of the action; `quotaNear` at ≥ 800 of the 1000 quota |
| `deviceMessage` | raw device text (never show untranslated to end users) |

**Device identity on screen:** `controllerId`/`targetId` is the hawkBit HEX id
(BCD-packed serial) — use it in API calls only. Every deployment payload that
carries it also carries `serialDisplay` (nominal serial, `AA.M.PP.SSS.NNNNN`,
`hexToDisplay()` in `src/common/utils/serial-number.ts`), which is what people see.

| `code` | Terminal? | Device message (exact, case-insensitive prefix) | Inference (older firmware) | `outcome` | pt-BR fallback |
|---|---|---|---|---|---|
| `download_retry` | no | `downloading artifact (attempt N, last rc=R at X/Y B)` | a `retrieved` newer than a `download`/`downloaded` entry, or ≥ 2 `downloading artifact` | `in_progress` | Baixando novamente · tentativa N (a anterior parou em P%) |
| `waiting_controller` | no | `waiting for controller: <not detected\|connect failed\|bench mode> (attempt N)` | a `retrieved` newer than `processing artifact` | `in_progress` | Aguardando o controlador no CAN (motivo) · tentativa N |
| `controller_not_found` | yes | `controller not found after N attempts (H h)` | — | `failed` | Controlador não encontrado após N tentativas |
| `download_exhausted` | yes | `download failed after N attempts (last rc=R)` | — | `failed` | Download falhou após N tentativas |
| `controller_apply_failed` | yes | `controller apply failed` | — | `failed` | O controlador não confirmou a atualização |
| `staging_failed` | yes | `staging <step> failed rc=R part=P` (legacy: `staging <step> falhou`, `caminho staging invalido`) | — | `failed` | Falha na memória do dispositivo ao preparar a atualização (step) |
| `artifact_invalid` | yes | `sha256 mismatch` · `sha256 hex invalida` · `artefato TAR invalido` · `stream fora de ordem` · `unknown artifact type` | — | `failed` | Arquivo de atualização inválido ou corrompido |
| `firmware_not_applied` | yes | `firmware was not applied by bootloader` | — | `failed` | O bootloader não aplicou o novo firmware |
| `device_error` | yes | any other `closed`+failure text | — | `failed` | Erro do dispositivo: <texto> |
| `quota_near` | no | — | action has ≥ 800 status entries and nothing else to explain | (phase) | Histórico de status perto do limite do servidor (N de 1000) |

Example (`target-statuses`, device waiting for its controller):

```json
{
  "controllerId": "1AC1500103414FFF",
  "serialDisplay": "26.C.15.001.03414",
  "outcome": "in_progress",
  "action": {
    "id": 1210, "type": "update", "active": true, "status": "running",
    "phase": "pending", "progress": 100,
    "message": "Aguardando o controlador no CAN (controlador não detectado) · tentativa 3",
    "diagnostic": { "code": "waiting_controller", "source": "device", "reason": "not_detected", "attempt": 3, "since": 1797557956000 }
  }
}
```
