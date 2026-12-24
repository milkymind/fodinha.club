import type { NextApiRequest, NextApiResponse } from 'next';
import { lobbyStore, StoreError } from '../../../lib/lobby-store';
import { addPlayerToGame } from '../../../lib/gameTracking';
import { safeClerkUserId } from '../../../lib/clerk-server';
import { joinGameSchema, validateRequest } from '../../../lib/validation';
import { generateSeatToken, hashSeatToken, projectLobby, emitProjectedLobby } from '../../../lib/game-server';

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'POST') {
    return res.status(405).json({ status: 'error', error: 'Method not allowed' });
  }
  try {
    const { id } = req.query;
    const bodyValidation = validateRequest(joinGameSchema, req.body);
    if (!bodyValidation.success) {
      return res.status(400).json({ status: 'error', error: bodyValidation.error });
    }
    const { player_name } = bodyValidation.data;
    const gameId = id as string;

    // Serialized: two simultaneous joins get distinct seats, and the
    // started/full checks are evaluated against committed state.
    const outcome = await lobbyStore.transition(
      gameId,
      { action: 'join-game', notFoundMessage: 'Lobby not found' },
      (draft) => {
        if (draft.gameStarted) throw new StoreError(400, 'Game already started');
        if (draft.players.length >= draft.maxPlayers) throw new StoreError(400, 'Lobby is full');
        const playerId = draft.players.reduce((max, p) => Math.max(max, p.id), 0) + 1;
        const seatToken = generateSeatToken();
        draft.players.push({ id: playerId, name: player_name, seatTokenHash: hashSeatToken(seatToken) });
        return { commit: true, result: { playerId, seatToken } };
      }
    );
    const { playerId, seatToken } = outcome.result!;

    const io = (res.socket as any)?.server?.io;
    emitProjectedLobby(io, gameId, outcome.snapshot.lobby, outcome.version);

    // Fire-and-forget tracking (see play-card): never block emit/response
    // on Supabase latency.
    void (async () => {
      try {
        const clerkUserId = safeClerkUserId(req);
        const joiningUserId = clerkUserId || `guest_${Date.now()}_${Math.random().toString(36).substring(7)}`;
        await addPlayerToGame(gameId, joiningUserId, playerId, player_name);
      } catch (error) {
        console.error('Failed to add player to game tracking:', error);
      }
    })();

    return res.status(200).json({
      status: 'success',
      player_id: playerId,
      seat_token: seatToken,
      version: outcome.version,
      lobby: projectLobby(outcome.snapshot.lobby, playerId),
    });
  } catch (error: any) {
    if (error?.status) return res.status(error.status).json({ status: 'error', error: error.message });
    console.error('Error joining game:', error);
    return res.status(500).json({ status: 'error', error: 'Failed to join game' });
  }
}
