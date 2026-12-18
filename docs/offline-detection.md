# Offline detection — polling, overdue grace, deadline sweep, OTA hold

How long a powered-off Ninbus takes to show **offline**, what each knob costs,
and why devices executing an OTA are not flagged offline.

## 1. The rule (single source of truth = hawkBit)

hawkBit flags a target **overdue** when

```
now > lastRequestAt + pollingTime + pollingOverdueTime
```

`connectionStatus` is `connected` iff the target has polled and is not overdue
(`extractTargetData`, `src/modules/devices/sync-core.ts`). The API never forms a
second opinion — it only decides **when** to read hawkBit's verdict.

Only the DDI **poll** (`GET /{tenant}/controller/v1/{id}`) refreshes
`lastRequestAt`. `deploymentBase` GETs and feedback POSTs do **not** (measured
on hawkBit 1.0.3). This matters for OTA (§4).

## 2. Latency budget

| Part | Default | Knob |
|---|---|---|
| Time until the device's next expected poll | 0 – 60 s | `HAWKBIT_POLLING_TIME` (pushed to hawkBit `pollingTime`) |
| Overdue grace | 60 s | `HAWKBIT_POLLING_OVERDUE_TIME` (pushed to hawkBit `pollingOverdueTime`) |
| Until the API reads the verdict | ≤ 10 s | `HAWKBIT_OFFLINE_SWEEP_SEC` |
| **Power cut → offline** | **~1 – 2 min** | |

Before this change: polling 5 min + hawkBit's default grace 5 min + rotating
pass ≤ 2.5 min → **5 – 12.5 min**.

The grace must absorb one failed poll: the firmware retries 45 s after a failure
(`backoffDelayMs`, Ninbus-v4 `ddi_sm.hpp`), so 60 s keeps a single network
glitch from flapping the device offline.

### Cost of the polling interval

DDI requests/s on hawkBit = devices ÷ polling seconds (each poll also writes
`lastTargetQuery` in hawkBit's DB).

| Fleet | 60 s | 120 s | 300 s |
|---|---|---|---|
| 5 k | 83 req/s | 42 req/s | 17 req/s |
| 55 k | 917 req/s | 458 req/s | 183 req/s |

Raise `HAWKBIT_POLLING_TIME` as the fleet grows; the grace and the sweep cost
nothing per device. Offline latency is always ≥ the polling interval — without
another signal (a heartbeat), a dead device cannot be told apart from a quiet one
before it misses its own deadline.

## 3. Offline deadline sweep (`src/modules/devices/offline-sweep.ts`)

Every `HAWKBIT_OFFLINE_SWEEP_SEC`, one Management API query asks hawkBit only
for targets whose last poll fell in the window that **just** crossed the
deadline:

```
q = lastcontrollerrequestat=ge=<previous cutoff>;lastcontrollerrequestat=lt=<now − polling − grace>
```

- Result size = devices that went silent during one tick — independent of fleet
  size (no full scan).
- Each returned target must carry hawkBit's own `pollStatus.overdue = true`
  (`confirmedOverdue`); if the pushed grace and ours ever disagree, nothing is
  invented — the rotating pass settles it later.
- Transitions go through the same chokepoint as the Connection Pass
  (`withConnectionWriteLock` → diff → `device_connections` telemetry → SSE).
- The cutoff advances only after a fully drained window; a failed fetch widens
  the next window, so nothing is skipped.
- The rotating Connection Pass stays as the safety net (online transitions,
  orphans, anything a sweep missed).

**Not the old local sweep.** The deadline sweep removed in iteration 56
(`docs/online-offline-root-fix-plan.md`) judged offline *locally* over frozen
rows. This one reads hawkBit fresh and only applies hawkBit's verdict sooner.

## 4. OTA hold

The firmware does not poll while it downloads and applies an update (the CAN
apply alone takes minutes), and feedback does not refresh `lastRequestAt`. With
60 s + 60 s, a device mid-OTA would read overdue after ~2 min.

Rows still connected locally whose target turns overdue **while it has an open
action** (`updateStatus = pending`) are checked with `findInFlightActions` (the
same rule as the deploy guard: picked-up action with recent server-side
activity). If in flight, the device is held connected until
`lastActivity + DEPLOY_INFLIGHT_STALE_MS` (15 min default), then re-evaluated:

- the update finishes → the device polls again → normal;
- the device died mid-OTA → no new activity → offline once the hold expires.

The hold is in memory (`offlineHolds`, `sync-core.ts`) and applied inside
`extractTargetData`, so every writer (pass, sweep, single-device SWR, sync
strategies) honours it. A restart loses it; the next tick re-derives it because
the row is still connected locally.

## 5. Configuration

| Variable | Default | Notes |
|---|---|---|
| `HAWKBIT_POLLING_TIME` | `00:01:00` | A super-admin override saved in the dashboard (`platform_settings.hawkbit_polling_time`) wins over `.env`. |
| `HAWKBIT_POLLING_OVERDUE_TIME` | `00:01:00` | Pushed to hawkBit at API start (retried until hawkBit is up). |
| `HAWKBIT_OFFLINE_SWEEP_SEC` | `10` | `0` disables the sweep (the pass still detects, later). |
| `HAWKBIT_MIN_POLLING_TIME` | `00:00:30` | Floor enforced by the hawkBit container. |
| `DEPLOY_INFLIGHT_STALE_MS` | `900000` | Also bounds the OTA hold. |

## 6. Drill (docker local)

`tmp/drill-offline.ts` (gitignored) — API built from this branch, polling 60 s,
grace 60 s, sweep 10 s; three simulated Ninbus over DDI with `TargetToken`:

| Scenario | Result |
|---|---|
| hawkBit tenant config after API start | `pollingTime=00:01:00`, `pollingOverdueTime=00:01:00` |
| A — polls once, then silent (power cut) | offline **127 s** after its last poll (120 s deadline + 7 s to the sweep tick), recorded by `[OFFLINE-SWEEP]`; telemetry `online → offline` |
| B — misses one poll, retries 45 s later | never shown offline |
| C — retrieved action + feedback every 60 s, no poll for 5 min | never shown offline; `OTA hold … kept online until lastActivity + 15 min` |

A power cut at a random moment after the last poll therefore shows offline
after 67 – 127 s.
