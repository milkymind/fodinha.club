import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isPooledDatabaseUrl } from './db-url.ts';

test('Neon pooled endpoint (-pooler host) is detected', () => {
  assert.equal(
    isPooledDatabaseUrl(
      'postgresql://user:pass@ep-cool-name-123456-pooler.us-east-2.aws.neon.tech/neondb?sslmode=require'
    ),
    true
  );
});

test('Neon direct endpoint is not pooled', () => {
  assert.equal(
    isPooledDatabaseUrl(
      'postgresql://user:pass@ep-cool-name-123456.us-east-2.aws.neon.tech/neondb?sslmode=require'
    ),
    false
  );
});

test('pgbouncer=true query param is detected on any host', () => {
  assert.equal(
    isPooledDatabaseUrl('postgres://user:pass@db.example.com:6543/app?pgbouncer=true'),
    true
  );
  assert.equal(
    isPooledDatabaseUrl('postgres://user:pass@pooler.example.com:6543/app'),
    true
  );
});

test('local/direct URLs and garbage are not pooled', () => {
  assert.equal(isPooledDatabaseUrl('postgres://postgres@localhost:5432/fodinha'), false);
  assert.equal(isPooledDatabaseUrl('not a url'), false);
  assert.equal(isPooledDatabaseUrl(''), false);
});
