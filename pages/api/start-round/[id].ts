import { NextApiRequest, NextApiResponse } from 'next';
import { lobbyStore, StoreError } from '../../../lib/lobby-store';
import {
  authenticateSeat, seatTokenFromRequest, isHost, projectGameState,
  emitProjectedState, idempotencyKeyFromRequest, LobbyPlayer,
} from '../../../lib/game-server';
import { createAwaitingState, startNextHand } from '../../../lib/game/engine';
import { createHandRecord, getCurrentHandId } from '../../../lib/gameTracking';

const cryptoRng = () => {
  const buf = new Uint32Array(1);
  if (typeof crypto !== 'undefined' && crypto.getRandomValues) {
    crypto.getRandomValues(buf);
    return buf[0] / 0x100000000;
  }
  return Math.random();
};

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'POST') {
    return res.status(405).json({ status: 'error', error: 'Method not allowed' });
  }
  const { id } = req.query;
  const gameId = id as string;
  const token = seatTokenFromRequest(req);
  let seat: LobbyPlayer | null = null;
  try {
    const outcome = await lobbyStore.transition(
      gameId,
      {
        action: 'start-round',
        idempotencyKey: idempotencyKeyFromRequest(req),
        notFoundMessage: 'Game not found',
        authorize: (draft) => {
          seat = authenticateSeat(draft, token);
          if (!isHost(draft, seat)) {
            throw new StoreError(403, 'Only the host can start the next hand');
          }
        },
      },
      (draft) => {
        if (!draft.gameState) {
          draft.gameState = createAwaitingState(draft.players, draft.lives);
        }
        if (draft.gameState.estado !== 'aguardando') {
          throw new StoreError(400, 'Cannot start round now');
        }
        startNextHand(draft.gameState, cryptoRng);
        draft.gameStarted = true;
        return { commit: true, result: null };
      }
    );

    const gameState = outcome.snapshot.lobby.gameState;
    if (!outcome.duplicate) {
      // Emit before DB tracking (see play-card): awaiting DB tracking here
      // delayed the new hand appearing on opponents' screens.
      const io = (res.socket as any)?.server?.io;
      emitProjectedState(io, gameId, gameState, outcome.version);
      // Hand-record tracking after commit only (never on a duplicate retry).
      if (gameState?.estado === 'apostas' && gameState.current_round === 1) {
        void (async () => {
          try {
            const calculatedHandNumber = gameState.cartas;
            const existingHandId = await getCurrentHandId(gameId);
            if (!existingHandId && calculatedHandNumber > 1) {
              await createHandRecord({
                gameId,
                handNumber: calculatedHandNumber,
                cardsPerPlayer: gameState.cartas || 1,
                dealerPlayerId: gameState.dealer || 1,
                middleCard: gameState.carta_meio,
                manilha: gameState.manilha || '',
                totalBets: 0,
              });
            }
          } catch (error) {
            console.error('Failed to create hand tracking record:', error);
          }
        })();
      }
    }

    return res.status(200).json({
      status: 'success',
      version: outcome.version,
      duplicate: outcome.duplicate,
      game_state: projectGameState(gameState, seat!.id),
    });
  } catch (error: any) {
    if (error?.status) return res.status(error.status).json({ status: 'error', error: error.message });
    console.error('Error starting round:', error);
    return res.status(500).json({ status: 'error', error: 'Failed to start round' });
  }
}
