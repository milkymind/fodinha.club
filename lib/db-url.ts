// Pure DATABASE_URL inspection, kept separate from lib/db.ts so it is
// unit-testable without opening a connection.
//
// Why: postgres.js uses prepared statements by default, which break
// behind PgBouncer in transaction-pooling mode ("prepared statement
// already exists" / protocol errors). Neon exposes pooling via a
// `-pooler` hostname (ep-xxx-pooler.<region>.aws.neon.tech) and other
// providers via `?pgbouncer=true`. For those URLs the client must pass
// `prepare: false`. Direct (non-pooled) URLs keep prepared statements.
export function isPooledDatabaseUrl(databaseUrl: string): boolean {
  let url: URL;
  try {
    url = new URL(databaseUrl);
  } catch {
    return false;
  }
  if (url.searchParams.get('pgbouncer') === 'true') return true;
  const host = url.hostname.toLowerCase();
  return host.includes('-pooler') || host.startsWith('pooler.');
}
