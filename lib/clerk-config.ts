// Clerk is OPTIONAL infrastructure (Phase 3): it only identity-links
// profiles/leaderboard stats for signed-in players. Guest gameplay uses
// seat tokens and must work with no Clerk keys at all — previously
// _app.tsx hard-blocked the whole app when the publishable key was
// missing.
//
// NEXT_PUBLIC_* is inlined at build time, so this is a build-time
// constant on the client and a plain env read on the server. Every
// component that calls Clerk hooks/components must be gated on
// `clerkEnabled` (hooks throw outside <ClerkProvider>); server routes
// must go through lib/clerk-server.ts safeClerkUserId().
export const clerkPublishableKey =
  process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY || undefined;

export const clerkEnabled = Boolean(clerkPublishableKey);
