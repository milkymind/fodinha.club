import type { NextApiRequest } from 'next';
import { getAuth } from '@clerk/nextjs/server';
import { clerkEnabled } from './clerk-config';

// Server-side Clerk is usable only with BOTH keys. Without them (or if
// getAuth throws because middleware didn't run / keys are malformed)
// callers get null = "guest", never an exception in the gameplay path.
export const clerkServerEnabled = Boolean(
  clerkEnabled && process.env.CLERK_SECRET_KEY
);

export function safeClerkUserId(req: NextApiRequest): string | null {
  if (!clerkServerEnabled) return null;
  try {
    return getAuth(req).userId ?? null;
  } catch {
    return null;
  }
}
