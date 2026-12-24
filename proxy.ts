import { clerkMiddleware } from '@clerk/nextjs/server'
import { NextResponse } from 'next/server'
import { clerkEnabled } from './lib/clerk-config'

// Clerk optional (Phase 3): with no publishable key, the proxy is a
// pass-through and the app runs guest-only. Guests play fully;
// leaderboard/profile saving is signed-in only (by design).
//
// With keys, this only makes auth state available to handlers
// (getAuth). Route protection lives in the handlers themselves
// (create-profile/get-profile/etc. return clean 401/503 JSON) —
// createRouteMatcher + auth.protect() here rewrote unauthenticated
// API calls to a sign-in page (404 HTML), and Clerk deprecates
// middleware path-gating.
const handler = clerkEnabled
  ? clerkMiddleware()
  : () => NextResponse.next()

export default handler

export const config = {
  matcher: [
    // Skip Next.js internals, static files, and /api/socket: the
    // Socket.IO route authenticates by seat token, never Clerk, and
    // running auth middleware on every long-poll/upgrade is needless
    // surface (and stalls when Clerk is unreachable/misconfigured).
    '/((?!_next|api/socket|[^?]*\\.(?:html?|css|js(?!on)|jpe?g|webp|png|gif|svg|ttf|woff2?|ico|csv|docx?|xlsx?|zip|webmanifest)).*)',
    // Always run for API routes (except socket, above) so getAuth works
    '/api/((?!socket(?:/|$)).*)',
  ],
}
