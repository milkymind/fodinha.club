import { NextApiRequest, NextApiResponse } from 'next';
import { lobbyStore, StoreError } from '../../../lib/lobby-store';
import {
  authenticateSeat, seatTokenFromRequest, projectGameState,
  emitProjectedState, idempotencyKeyFromRequest,
} from '../../../lib/game-server';
import { makeBetSchema, gameIdSchema, validateRequest, MakeBetRequest } from '../../../lib/validation';
import { recordPlayerBet, getCurrentHandId, getUserIdFromGame, updateHandTotalBets } from '../../../lib/gameTracking';
import { applyBet, validateBet, GameState } from '../../../lib/game/engine';

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'POST') {
    return res.status(405).json({ status: 'error', error: 'Method not allowed' });
  }
  try {
    const { id } = req.query;
    const gameId = Array.isArray(id) ? id[0] : id;
    const gameIdValidation = validateRequest(gameIdSchema, gameId);
    if (!gameIdValidation.success) {
      return res.status(400).json({ status: 'error', error: `Invalid game ID: ${gameIdValidation.error}` });
    }
    const bodyValidation = validateRequest(makeBetSchema, req.body);
    if (!bodyValidation.success) {
      return res.status(400).json({ status: 'error', error: bodyValidation.error });
    }
    const { player_id, bet } = bodyValidation.data as MakeBetRequest;
    const token = seatTokenFromRequest(req);
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');

    // One serialized transition: seat auth, idempotency, rules. A retry
    // with the same key returns duplicate:true without re-applying; a
    // legitimate repeat bet in a later hand uses a fresh key and applies.
    const outcome = await lobbyStore.transition(
      gameId as string,
      {
        action: 'make-bet',
        playerId: player_id,
        idempotencyKey: idempotencyKeyFromRequest(req),
        notFoundMessage: 'Game not found',
        authorize: (draft) => {
          const seat = authenticateSeat(draft, token);
          if (!seat || seat.id !== player_id) throw new StoreError(403, 'Invalid seat token');
        },
      },
      (draft) => {
        const gameState = draft.gameState as GameState;
        if (!gameState) throw new StoreError(404, 'Game state not found - game may not have started yet');
        const betCheck = validateBet(gameState, player_id, bet);
        if (!betCheck.ok) throw new StoreError(400, betCheck.error);
        const betResult = applyBet(gameState, player_id, bet);
        return { commit: true, result: betResult };
      }
    );

    if (!outcome.duplicate) {
      const betResult = outcome.result!;
      // Emit before DB tracking (see play-card): awaiting sequential
      // Supabase queries here delayed opponents' screens by seconds.
      const io = (res.socket as any)?.server?.io;
      emitProjectedState(io, gameId as string, outcome.snapshot.lobby.gameState, outcome.version, {
        source: 'make-bet', playerId: player_id, immediate: true,
      });
      void (async () => {
        try {
          const handId = await getCurrentHandId(gameId as string);
          const userId = await getUserIdFromGame(gameId as string, player_id);
          if (handId && userId) {
            await recordPlayerBet({
              gameId: gameId as string, handId, playerId: player_id, userId,
              betValue: bet, isLastToBet: betResult.isLastToBet,
              livesBeforeBet: betResult.livesBeforeBet,
            });
          }
          if (betResult.allBet && handId) {
            await updateHandTotalBets(handId, betResult.somaPalpites);
          }
        } catch (error) {
          console.error('Failed to track bet in metrics database:', error);
        }
      })();
    }

    return res.status(200).json({
      status: 'success',
      version: outcome.version,
      duplicate: outcome.duplicate,
      game_state: projectGameState(outcome.snapshot.lobby.gameState, player_id),
    });
  } catch (error: any) {
    if (error?.status) return res.status(error.status).json({ status: 'error', error: error.message });
    console.error(`Error in make-bet handler for game ${req.query.id}:`, error);
    return res.status(500).json({ status: 'error', error: 'Server error - please try again', details: error instanceof Error ? error.message : 'Unknown error' });
  }
}
