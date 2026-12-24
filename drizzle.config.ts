import type { Config } from 'drizzle-kit';
import * as dotenv from 'dotenv';

// Load environment variables from .env.local
dotenv.config({ path: '.env.local' });

if (!process.env.DATABASE_URL) {
  throw new Error(
    [
      'DATABASE_URL not found!',
      '',
      'Set it in .env.local (project root) or the shell environment:',
      'DATABASE_URL=postgresql://user:password@host/dbname?sslmode=require',
      '',
      'Use your own Postgres (Neon free tier planned — see docs/DATABASE.md).',
      'For migrations prefer the DIRECT (non-pooler) Neon connection string.',
    ].join('\n')
  );
}

export default {
  schema: './lib/schema.ts',
  out: './drizzle',
  dialect: 'postgresql',
  dbCredentials: {
    url: process.env.DATABASE_URL,
  },
} satisfies Config;
