import type { NextApiRequest, NextApiResponse } from 'next';
import { lobbyStore } from '../../../lib/lobby-store';
import { authenticateSeat, seatTokenFromRequest, projectLobby } from '../../../lib/game-server';
import { onlinePlayerIds } from '../../../lib/presence';

// Pure read. The old forceCleanup player-removal block is gone: players
// leave only via leave-game; abandoned lobbies are reaped by the store
// TTL sweep. Authenticated reads touch TTL metadata only (no version bump).
export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  try {
    const { id } = req.query;
    const snapshot = lobbyStore.getSnapshot(id as string);
    if (!snapshot) {
      return res.status(404).json({ status: 'error', error: 'Lobby not found' });
    }
    const seat = authenticateSeat(snapshot.lobby, seatTokenFromRequest(req));
    if (seat) lobbyStore.touch(id as string);

    // ?light=1: lobby metadata only (no projected gameState) for the
    // 2s phase-transition fallback polls.
    const light = req.query.light === '1';
    const online = onlinePlayerIds(id as string);
    // Presence rides the ETag: it changes without a version bump, and
    // a 304 must not hide a player going offline from fallback polls.
    const etag = `"v${snapshot.version}-${seat ? seat.id : 'spec'}${light ? '-light' : ''}-p${online.join('.')}"`;
    res.setHeader('ETag', etag);
    res.setHeader('Cache-Control', 'private, no-cache');
    // Next may weaken our ETag to W/"..." on the wire; normalize before comparing.
    const ifNoneMatch = (req.headers['if-none-match'] || '').replace(/^W\//, '');
    if (ifNoneMatch === etag) {
      return res.status(304).end();
    }
    // Raw write: res.json() would overwrite our ETag with Next's
    // body-hash ETag, breaking version-based If-None-Match.
    const lobby = projectLobby(snapshot.lobby, seat?.id ?? null);
    if (light) lobby.gameState = null;
    const body = JSON.stringify({
      status: 'success',
      version: snapshot.version,
      onlinePlayerIds: online,
      lobby,
    });
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(body),
      ETag: etag,
      'Cache-Control': 'private, no-cache',
    });
    return res.end(body);
  } catch (error) {
    console.error('Error getting lobby info:', error);
    return res.status(500).json({ status: 'error', error: 'Failed to get lobby info' });
  }
}
