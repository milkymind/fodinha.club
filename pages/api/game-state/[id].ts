import { NextApiRequest, NextApiResponse } from 'next';
import { lobbyStore } from '../../../lib/lobby-store';
import { authenticateSeat, seatTokenFromRequest, projectGameState } from '../../../lib/game-server';
import { onlinePlayerIds } from '../../../lib/presence';

// Pure read: no activity mutation, no round advance (the server timer in
// lib/game-server owns that), no player cleanup. The only write is a
// metadata-only TTL touch for authenticated seats — no version bump, so
// repeated GETs return the same version and honor If-None-Match.
export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  const { id } = req.query;
  try {
    const snapshot = lobbyStore.getSnapshot(id as string);
    if (!snapshot) {
      return res.status(404).json({ status: 'error', error: 'Game not found' });
    }
    if (!snapshot.lobby.gameState) {
      return res.status(404).json({ status: 'error', error: 'Game state not found - game may not have started yet' });
    }
    const seat = authenticateSeat(snapshot.lobby, seatTokenFromRequest(req));
    if (seat) lobbyStore.touch(id as string);

    const online = onlinePlayerIds(id as string);
    const etag = `"v${snapshot.version}-${seat ? seat.id : 'spec'}-p${online.join('.')}"`;
    res.setHeader('ETag', etag);
    res.setHeader('Cache-Control', 'private, no-cache');
    // Next may weaken our ETag to W/"..." on the wire; normalize before comparing.
    const ifNoneMatch = (req.headers['if-none-match'] || '').replace(/^W\//, '');
    if (ifNoneMatch === etag) {
      return res.status(304).end();
    }
    // Raw write: res.json() would overwrite our ETag with Next's
    // body-hash ETag, breaking version-based If-None-Match.
    const body = JSON.stringify({
      status: 'success',
      version: snapshot.version,
      onlinePlayerIds: online,
      game_state: projectGameState(snapshot.lobby.gameState, seat?.id ?? null),
    });
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(body),
      ETag: etag,
      'Cache-Control': 'private, no-cache',
    });
    return res.end(body);
  } catch (error) {
    console.error(`Error in game-state handler for game ${id}:`, error);
    return res.status(500).json({
      status: 'error', error: 'Server error - please try again later',
      message: error instanceof Error ? error.message : 'Unknown error',
    });
  }
}
