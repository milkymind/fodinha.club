import { NextApiRequest, NextApiResponse } from 'next';
import { lobbyStore, StoreError } from '../../../lib/lobby-store';
import {
  authenticateSeat, seatTokenFromRequest, isHost, projectLobby, emitProjectedLobby,
} from '../../../lib/game-server';

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'POST') {
    return res.status(405).json({ status: 'error', error: 'Method not allowed' });
  }
  const { gameId } = req.query;
  const { player_id } = req.body || {};
  if (!gameId || typeof gameId !== 'string') {
    return res.status(400).json({ status: 'error', error: 'Game ID is required' });
  }
  if (!player_id || typeof player_id !== 'number') {
    return res.status(400).json({ status: 'error', error: 'Player ID is required' });
  }
  const token = seatTokenFromRequest(req);
  try {
    // Players who explicitly left are already gone; everyone still seated
    // stays (a dropped socket is not a leave). No player removal happens
    // here or in any GET.
    const outcome = await lobbyStore.transition(
      gameId,
      {
        action: 'return-to-lobby',
        playerId: player_id,
        notFoundMessage: 'Game not found',
        authorize: (draft) => {
          const seat = authenticateSeat(draft, token);
          if (!seat || seat.id !== player_id || !isHost(draft, seat)) {
            throw new StoreError(403, 'Only the host can return the game to lobby');
          }
        },
      },
      (draft) => {
        draft.gameStarted = false;
        draft.gameState = null;
        draft.lastPlayerCleanup = new Date().toISOString();
        draft.lastUpdated = new Date().toISOString();
        return { commit: true, result: null };
      }
    );
    lobbyStore.clearTimer(gameId);

    const io = (res.socket as any)?.server?.io;
    if (io) {
      // Per-socket projected lobby in the lobby-returned payload itself,
      // so every seated player (host + guests, incl. on the game-over
      // screen) can transition straight to the lobby screen from this
      // one push without a follow-up fetch.
      emitProjectedLobby(io, gameId, outcome.snapshot.lobby, outcome.version,
        'lobby-returned', { message: 'Game has returned to lobby' });
      emitProjectedLobby(io, gameId, outcome.snapshot.lobby, outcome.version);
    }
    return res.status(200).json({
      status: 'success',
      message: 'Game returned to lobby successfully',
      version: outcome.version,
      lobby: projectLobby(outcome.snapshot.lobby, player_id),
    });
  } catch (error: any) {
    if (error?.status) return res.status(error.status).json({ status: 'error', error: error.message });
    console.error('Error returning to lobby:', error);
    return res.status(500).json({ status: 'error', error: 'Internal server error' });
  }
}
