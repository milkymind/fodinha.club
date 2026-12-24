# Database (owned Postgres / Neon)

The database is **optional infrastructure**: it backs profiles, the
leaderboard, and game tracking only. Gameplay state is in-memory, guest
games work with no database at all, and guest results are never saved.
Only signed-in (Clerk) players get profiles/leaderboard rows, created
automatically on sign-in / first tracked game.

History: the original Postgres was hosted on a friend's Supabase
account. We have no access to it, so there is **no data migration** —
moving to an owned database starts the leaderboard/profiles fresh.
The friend should rotate that Supabase DB password: an old credential
for it exists in this repo's git history (removed from the tree, but
history retains it).

## Cutover runbook (Neon free tier)

1. **Create the Neon project** (neon.tech, free plan). Pick the AWS
   region closest to the app service (Render Virginia → `us-east-1`
   N. Virginia or `us-east-2` Ohio). Default database/role are fine.
2. **Copy two connection strings** from the Neon dashboard
   (Connection Details):
   - **Pooled** (`...-pooler.<region>.aws.neon.tech`) → this becomes
     the app's `DATABASE_URL`. The app auto-detects `-pooler` hosts
     and disables prepared statements for PgBouncer
     (`lib/db-url.ts`); nothing else to configure.
   - **Direct** (same host without `-pooler`) → use for migrations.
3. **Run migrations** against the fresh database (from a checkout of
   this branch):

   ```bash
   DATABASE_URL='<direct connection string>' npm run db:migrate
   ```

   This applies `drizzle/0000`–`0007` from scratch (profiles, games,
   game_participants, game_hands, game_rounds, player_bets,
   card_plays, player_stats). Verified end-to-end against an
   ephemeral Postgres before this runbook was written.
4. **Set the app env var**: on the preview service (Render dashboard →
   service → Environment), set `DATABASE_URL` to the **pooled**
   string and redeploy/restart. Locally, put it in `.env.local`.
5. **Verify**:
   - `GET /api/leaderboard?metric=winPercentage` returns
     `status: "success"` with an empty leaderboard (not
     `"unavailable"`).
   - Sign in with Clerk once → a `profiles` row is created
     (Neon dashboard → Tables → profiles).
   - Play a signed-in game → rows appear in `games` /
     `game_participants`.

## Rollback

Remove `DATABASE_URL` from the service env and restart. Gameplay is
unaffected; leaderboard/profile endpoints return their clean
unavailable state. No code change needed either direction.

## Notes

- Schema source of truth: `lib/schema.ts`; migrations in `drizzle/`
  (`npm run db:generate` after schema edits, `npm run db:migrate` to
  apply). Prefer the direct connection string for drizzle-kit.
- Any Postgres works — Neon is just the planned free host. A URL with
  `?pgbouncer=true` also triggers `prepare: false`.
- Tracking writes are fire-and-forget after the game state emit, so a
  slow/dead database can never delay gameplay; it can only lose
  tracking rows.
