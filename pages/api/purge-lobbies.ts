import { NextApiRequest, NextApiResponse } from 'next';
import { lobbyStore } from '../../lib/lobby-store';

// Admin-only manual purge. Normal cleanup is the store's in-process TTL
// sweep (2h active / 30min finished-or-empty); this endpoint exists for
// operator intervention with an explicit max age.
export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'DELETE') {
    return res.status(405).json({ error: 'Method not allowed' });
  }
  const purgeSecret = process.env.PURGE_SECRET;
  if (!purgeSecret || req.headers['x-purge-secret'] !== purgeSecret) {
    return res.status(403).json({ error: 'Forbidden' });
  }
  try {
    const { maxAgeDays = 7, dryRun = false } = req.query;
    const parsedMaxAge = Number(maxAgeDays);
    const maxAgeInDays = Number.isFinite(parsedMaxAge) && parsedMaxAge >= 0 ? parsedMaxAge : 7;
    const isDryRun = dryRun === 'true';
    const cutoff = Date.now() - maxAgeInDays * 24 * 60 * 60 * 1000;

    const snapshots = lobbyStore.listSnapshots();
    const lobbiesToPurge = snapshots
      .filter((s) => s.lastActivityAt < cutoff)
      .map((s) => s.lobby.gameId);
    if (!isDryRun) {
      await Promise.all(lobbiesToPurge.map((gameId) => lobbyStore.delete(gameId)));
    }
    return res.status(200).json({
      totalLobbies: snapshots.length,
      lobbiesPurged: isDryRun ? 0 : lobbiesToPurge.length,
      lobbiesToPurge,
      isDryRun,
      maxAgeInDays,
    });
  } catch (error) {
    console.error('Error purging lobbies:', error);
    return res.status(500).json({ error: 'Failed to purge lobbies' });
  }
}
