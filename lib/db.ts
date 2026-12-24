// Postgres (Neon or any provider — see docs/DATABASE.md) is OPTIONAL: it only backs
// profiles / leaderboard / game-tracking. Gameplay state lives in the
// in-memory lobby store and must never hard-depend on this database.
//
// Previously this module threw at import time when DATABASE_URL was
// unset, which 500'd every route that transitively imported it —
// including create-game/join/play via lib/gameTracking. Now:
//  - import never throws;
//  - `dbEnabled` lets DB-purpose routes return a clean 503;
//  - touching `db` while disabled throws a catchable error, which the
//    gameplay routes' best-effort tracking try/catch already absorbs.
import { drizzle, PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import * as schema from './schema';
import { isPooledDatabaseUrl } from './db-url';

const databaseUrl = process.env.DATABASE_URL;

export const dbEnabled = !!databaseUrl;

function disabledDb(): PostgresJsDatabase<typeof schema> {
  return new Proxy({} as PostgresJsDatabase<typeof schema>, {
    get() {
      throw new Error(
        'DATABASE_URL is not set — profiles/leaderboard/tracking are disabled'
      );
    },
  });
}

export const db: PostgresJsDatabase<typeof schema> = databaseUrl
  ? drizzle(
      postgres(databaseUrl, {
        connect_timeout: 5,
        idle_timeout: 20,
        max: 5,
        // PgBouncer transaction pooling (Neon -pooler endpoint) cannot
        // do prepared statements; direct connections keep them.
        ...(isPooledDatabaseUrl(databaseUrl) ? { prepare: false } : {}),
      }),
      { schema }
    )
  : disabledDb();

export { schema };
