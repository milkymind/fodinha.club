import { NextApiRequest, NextApiResponse } from 'next';
import { lobbyStore, StoreError } from '../../../lib/lobby-store';
import {
  authenticateSeat, seatTokenFromRequest, projectGameState,
  emitProjectedState, idempotencyKeyFromRequest, scheduleRoundAdvance,
} from '../../../lib/game-server';
import { playCardSchema, gameIdSchema, validateRequest, PlayCardRequest } from '../../../lib/validation';
import { advanceRoundOver, applyPlay, GameState } from '../../../lib/game/engine';
import {
  recordCardPlay, createRoundRecord, completeRound, completeTiedRound,
  completeHand, completeGame, getCurrentHandId, getCurrentRoundId, getUserIdFromGame,
} from '../../../lib/gameTracking';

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
    const bodyValidation = validateRequest(playCardSchema, req.body);
    if (!bodyValidation.success) {
      return res.status(400).json({ status: 'error', error: bodyValidation.error });
    }
    const { player_id, card_index } = bodyValidation.data as PlayCardRequest;
    const token = seatTokenFromRequest(req);
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');

    const outcome = await lobbyStore.transition(
      gameId as string,
      {
        action: 'play-card',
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
        if (!gameState) throw new StoreError(404, 'Game state not found');
        // Belt-and-braces: the round-advance timer is the primary path,
        // but attempting the advance here too cannot double-advance —
        // it runs serialized on the draft and the engine guard
        // (estado==='round_over' && dwell elapsed) makes it idempotent.
        // It covers a timer lost to e.g. an io-less schedule. If the play
        // then fails validation the draft (incl. the advance) is discarded
        // and the pending timer/next play retries it.
        advanceRoundOver(gameState);
        const pre = {
          multiplicadorBefore: gameState.multiplicador || 1,
          somaPalpitesBefore: gameState.soma_palpites,
          cartasBefore: gameState.cartas,
          roundBefore: gameState.current_round || 1,
        };
        const played = applyPlay(gameState, player_id, card_index);
        if (!played.ok) throw new StoreError(400, played.error);
        return { commit: true, result: { played, pre } };
      }
    );

    const gameState = outcome.snapshot.lobby.gameState as GameState;
    if (!outcome.duplicate) {
      const { played, pre } = outcome.result!;
      // Emit BEFORE any DB tracking: tracking is several sequential
      // Supabase queries and awaiting it here delayed the opponent's
      // screen by 5-10s in playtest. Gameplay state is already
      // committed; tracking is best-effort and runs fire-and-forget.
      const io = (res.socket as any)?.server?.io;
      emitProjectedState(io, gameId as string, gameState, outcome.version);
      if (gameState.estado === 'round_over') {
        scheduleRoundAdvance(io, gameId as string);
      }
      void (async () => {
      try {
        const handId = await getCurrentHandId(gameId as string);
        let roundId = handId ? await getCurrentRoundId(handId) : null;
        if (played.mesaLengthBefore === 0 && handId) {
          const roundRecord = await createRoundRecord({
            gameId: gameId as string, handId, roundNumber: pre.roundBefore,
            multiplierValue: pre.multiplicadorBefore,
            isMultiplierRound: pre.somaPalpitesBefore === pre.cartasBefore,
          });
          roundId = roundRecord.id;
        }
        if (handId && roundId) {
          const playerUserId = await getUserIdFromGame(gameId as string, player_id);
          if (playerUserId) {
            await recordCardPlay({
              gameId: gameId as string, handId, roundId, playerId: player_id,
              userId: playerUserId, cardPlayed: played.card,
              playOrder: played.mesaLengthBefore + 1,
            });
          }
        }
        if (played.trickResolved && roundId) {
          if (played.isTie) await completeTiedRound(roundId);
          else if (played.winner !== null && played.winningCard) {
            await completeRound(roundId, played.winner, played.winningCard);
          }
        }
        if (played.handComplete && handId) await completeHand(handId, gameState.vitorias);
        if (played.gameEnded) {
          const finalResults = gameState.players.map((pid) => ({
            playerId: pid,
            userId: 'anonymous',
            finalPosition: gameState.eliminados.includes(pid) ? gameState.players.length : 1,
            livesRemaining: gameState.vidas[pid] || 0,
            isWinner: !gameState.eliminados.includes(pid),
          }));
          for (const result of finalResults) {
            result.userId = (await getUserIdFromGame(gameId as string, result.playerId)) || 'anonymous';
          }
          await completeGame(gameId as string, finalResults);
        }
      } catch (error) {
        console.error('Error tracking card play:', error);
      }
      })();
    }

    return res.status(200).json({
      status: 'success',
      version: outcome.version,
      duplicate: outcome.duplicate,
      game_state: projectGameState(gameState, player_id),
    });
  } catch (error: any) {
    if (error?.status) return res.status(error.status).json({ status: 'error', error: error.message });
    console.error(`Error in play-card handler for game ${req.query.id}:`, error);
    return res.status(500).json({ status: 'error', error: 'Server error - please try again', details: error instanceof Error ? error.message : 'Unknown error' });
  }
}
