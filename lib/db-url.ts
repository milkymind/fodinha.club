// Pure DATABASE_URL inspection, kept separate from lib/db.ts so it is
// unit-testable without opening a connection.
//
// Why: postgres.js uses prepared statements by default, which break
// behind PgBouncer in transaction-pooling mode ("prepared statement
// already exists" / protocol errors). Neon exposes pooling via a
// `-pooler` hostname (ep-xxx-pooler.<region>.aws.neon.tech) and other
// providers via `?pgbouncer=true`. For those URLs the client must pass
// `prepare: false`.
//
// All *.neon.tech hosts are treated as pooled, including the direct
// endpoint: both sit behind Neon's proxy, the direct/pooled strings
// differ by one hostname token (easy to paste the wrong one into a
// host env var), and prepared statements buy this app nothing —
// queries are small, infrequent, and never in the gameplay path.
// Disabling prepare for every Neon host removes that whole failure
// class. Non-Neon direct URLs keep prepared statements.
export function isPooledDatabaseUrl(databaseUrl: string): boolean {
  let url: URL;
  try {
    url = new URL(databaseUrl);
  } catch {
    return false;
  }
  if (url.searchParams.get('pgbouncer') === 'true') return true;
  const host = url.hostname.toLowerCase();
  return host.includes('-pooler') || host.startsWith('pooler.') || host.endsWith('.neon.tech');
}
