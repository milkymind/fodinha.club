import { NextApiRequest, NextApiResponse } from 'next';
import { lobbyStore, StoreError } from '../../../lib/lobby-store';
import { authenticateSeat, seatTokenFromRequest, emitProjectedLobby } from '../../../lib/game-server';

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'POST') {
    return res.status(405).json({ status: 'error', error: 'Method not allowed' });
  }
  const { id } = req.query;
  const { player_id } = req.body || {};
  if (!id || typeof id !== 'string') {
    return res.status(400).json({ status: 'error', error: 'Game ID is required' });
  }
  if (!player_id || typeof player_id !== 'number') {
    return res.status(400).json({ status: 'error', error: 'Player ID is required' });
  }
  const token = seatTokenFromRequest(req);
  try {
    const outcome = await lobbyStore.transition(
      id,
      {
        action: 'leave-game',
        playerId: player_id,
        notFoundMessage: 'Game not found',
        authorize: (draft) => {
          const seat = authenticateSeat(draft, token);
          if (!seat || seat.id !== player_id) throw new StoreError(403, 'Invalid seat token');
        },
      },
      (draft) => {
        const before = draft.players.length;
        draft.players = draft.players.filter((p) => p.id !== player_id);
        if (draft.players.length === before) {
          return { commit: false, result: { removed: false } };
        }
        draft.lastPlayerCleanup = new Date().toISOString();
        draft.lastUpdated = new Date().toISOString();
        if (draft.players.length === 0 && !(draft.gameStarted && draft.gameState)) {
          // Never-started empty lobby resets; an active game keeps its
          // state for reconnection (TTL sweep eventually reaps it).
          draft.gameStarted = false;
          draft.gameState = null;
        }
        return { commit: true, result: { removed: true } };
      }
    );

    const lobby = outcome.snapshot.lobby;
    if (!outcome.result!.removed) {
      return res.status(200).json({
        status: 'success', message: 'Player was not in lobby',
        players_remaining: lobby.players.length, version: outcome.version,
      });
    }
    const io = (res.socket as any)?.server?.io;
    if (io) {
      io.to(id).emit('player-left', {
        playerId: player_id, gameId: id,
        playersRemaining: lobby.players.length, reason: 'explicit_leave',
        version: outcome.version,
      });
      emitProjectedLobby(io, id, lobby, outcome.version);
    }
    return res.status(200).json({
      status: 'success',
      message: 'Player removed from lobby successfully',
      players_remaining: lobby.players.length,
      new_host: lobby.players.length > 0 ? { id: lobby.players[0].id, name: lobby.players[0].name } : null,
      version: outcome.version,
    });
  } catch (error: any) {
    if (error?.status) return res.status(error.status).json({ status: 'error', error: error.message });
    console.error('Error removing player from lobby:', error);
    return res.status(500).json({ status: 'error', error: 'Internal server error' });
  }
}
