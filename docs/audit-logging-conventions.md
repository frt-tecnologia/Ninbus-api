# Audit Logging Conventions

> Contract for the two-tier audit system (activity_log + auth_events).
> Source of truth for the plan: `docs/audit-logging-expansion-plan.md` (v3.1).

## The two tiers

| | Tier 1 — `activity_log` | Tier 2 — `auth_events` |
|---|---|---|
| Content | Domain mutations (company, device, deployment…) | login / logout / sse_open / sse_close |
| Volume | ~hundreds/day (human) | up to ~30k/day (the whole point of the cheap tier) |
| Write | `logActivity()` — direct `await` (best-effort) | `logAuthEvent()` — **fire-and-forget** (void, never awaited by callers) |
| Row | rich (~200B, snapshots) | ultra-thin (~90B, FK + enum + inet + 4B UA FK) |
| Retention | default **eternal** (audit) | default 60d, monthly partitions, DROP PARTITION |
| Read | `/api/admin/activity` | `/api/admin/auth-events` |

## Rules (the contract)

1. **One helper per tier** — `logActivity()` / `logAuthEvent()`. Routes NEVER do
   `db.insert` into a log table directly. Auth hooks have double try/catch: a
   log failure never breaks (or slows) authentication.
2. **Naming** — action = `<entity>.<verbo_passado>` (e.g. `device.renamed`).
   The Drizzle enum (`activityActionEnum`) is the single source of valid actions.
3. **Best-effort is sacred** — logging failures are swallowed and WARN-logged;
   the primary mutation is never affected.
4. **Judgment framework BEFORE a new enum value** — a candidate action must
   satisfy ≥1 of R1–R4 (domain state mutation / irreversibility / security /
   self-audit) and violate none of N1–N4 (reads, cosmetic metadata,
   high-frequency noise, already-captured elsewhere). Full framework in the
   plan §1.
5. **Snapshots** — `actorEmail` + `entityLabel` always (they survive deletions);
   entity content NEVER goes into metadata. `{from,to}` only for renames (strings)
   and group moves (category assignment: arrays of category NAMES, never ids).
6. **Metadata = whitelist only** — `{from,to}` (rename strings / category-name
   arrays) · `{serialNumber}` · `{role}` ·
   `{count}` · `{version,type}` · `{targetId,actionId}` · `{hawkbitTargetId}` ·
   `{key,from,to}` (settings). Never passwords, tokens, entity dumps or raw id
   arrays. A no-op mutation (same state) is NOT logged (N1).
7. **IP capture** — always via `getAuditIp(request)`
   (`src/common/audit/ip.ts`, last hop of `x-forwarded-for`). The password is
   never logged nor persisted.
8. **Null semantics** — `actorUserId: null` = system actor; `companyId: null` =
   platform-level action.
9. **Append-only absolute** — no UPDATE on log tables, ever. Expiration (when
   explicitly enabled) deletes in batches or drops whole partitions.
10. **Runtime-editable retention, per class** — UI row (`platform_settings`,
    keys `obs_*`) wins over the env bootstrap default. Defaults:
    activity_log eternal · auth_events 60d · device_connections 90d. The PUT
    reconfirms the caller password (5 failed attempts/15min → 429) and the
    change itself is audited (`settings.updated` `{key,from,to}`) — without
    that, log deletion would be invisible.
11. **Reads are superAdmin-only** — server-side aggregation, backwards cursor
    (`before`), schemas in each module's `schemas.ts` with `t.Date()`.

## Instrumentation map (call sites)

- Tier 1: 17 route files via `logActivity` (see `grep -rl logActivity src/modules`).
- Tier 2 hooks: `common/config/auth.ts` databaseHooks (session.create → login;
  user.create → user.registered), `POST /sign-out` (logout — in the ROUTE, not
  the session.delete hook, so expired-session cleanup never fakes logouts),
  `designateMember` (designation.created), `resolvePendingMembers`
  (designation.claimed), SSE routes (sse_open/sse_close, coalesced 5min/user).
- Presence (who is connected NOW): SSE emitter in-memory map —
  `GET /api/admin/presence`. Zero storage; the trail lives in auth_events.

## Partition maintenance

`partition-utils.ts` owns the `{table}_YYYYmMM` scheme for auth_events (0028)
and device_connections (0029): `createMonthlyPartitionsAhead` (boot + hourly,
2 ahead) and `dropMonthlyPartitionsBefore` (O(1) retention). Migrations for
partition conversions are `drizzle-kit generate --custom` (temp-name strategy —
ALTER TABLE RENAME does not rename owned sequences, so a same-name recreate
collides with 42P07).
