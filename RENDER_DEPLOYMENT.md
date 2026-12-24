# Deployment (Render)

Single Next.js service: the same Node process serves the pages, the REST
API (`pages/api/*`) and Socket.IO (path `/api/socket`). REST is
authoritative for mutations; Socket.IO is push-only (versioned,
per-player projected state + presence).
There is no separate frontend/backend split and no Vite. Lobby/game state
is **in-memory in that one process** (`lib/lobby-store.ts`: serialized,
versioned, idempotent transitions), so:

- Run **exactly 1 instance**. Scaling out would split lobbies across
  processes with no shared state.
- Deploys/restarts/sleep-wake **wipe live games**. Finished-game history
  survives only in Postgres (below), if configured.
- Abandoned lobbies are reaped in-process by TTL: 2h inactivity, 30min
  for finished or empty lobbies. No file/DB cleanup job runs at start.
- Future option if that stops being acceptable: Postgres/Redis-backed
  lobby state, or Durable-Object-per-lobby. Not implemented.

## Render service

`render.yaml` is the source of truth: Node web service, build
`npm install --include=dev && npm run build`, start `npm run start`
(plain `next start`), health check `/api/health`, PR preview deploys
enabled in the dashboard.

Free plan caveat: the service sleeps after ~15 min without inbound
traffic and takes ~1 min to wake — the first player to open a lobby
after idle eats that. A paid instance never sleeps. (See the deployment
assessment in the repo review notes for alternatives/costs.)

## Environment variables

Required:

| Var | Purpose |
|---|---|
| `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY` | Clerk auth (optional: guest-only boot without keys; required for signed-in profiles/leaderboard saving) |
| `CLERK_SECRET_KEY` | Clerk server auth |

Optional — gameplay works without all of these:

| Var | Purpose |
|---|---|
| `DATABASE_URL` | Owned Postgres (Neon free tier planned; docs/DATABASE.md) for profiles/leaderboard/game-tracking only. Unset = those features return 503 / tracking is skipped; games still run. |
| `PURGE_SECRET` | Enables the admin `DELETE /api/purge-lobbies` endpoint (header must match). Unset = endpoint disabled. |
| `DISCORD_BUG_WEBHOOK_URL` | Bug-report modal → Discord |
| `DISCORD_PUSH_WEBHOOK_URL` + `GITHUB_WEBHOOK_SECRET` | GitHub push webhook → Discord |

The database is **plain hosted Postgres** via `DATABASE_URL`
(Drizzle + postgres-js) — no provider Auth/Storage/Realtime, no anon key.
Any Postgres works (Neon, local, …) — just change the URL; Neon pooled
(`-pooler`) endpoints are auto-detected and get `prepare: false` for
PgBouncer. Schema: `lib/schema.ts`; bootstrap/cutover runbook:
`docs/DATABASE.md` (migrations via `npm run db:migrate`).

## Local run

```bash
npm install
npm test          # engine + lobby-store unit tests (node:test, no DB needed)
npm run build && npm run start
```

With only the two Clerk keys set, guest games work fully; leaderboard
and profiles stay off until `DATABASE_URL` points at a Postgres with
the schema migrated.
