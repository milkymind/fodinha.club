import { NextApiRequest, NextApiResponse } from 'next';
import { lobbyStore, StoreError } from '../../../lib/lobby-store';
import { markGameAsStarted } from '../../../lib/gameTracking';
import {
  authenticateSeat, seatTokenFromRequest, isHost, emitProjectedState,
  emitProjectedLobby, projectGameState, idempotencyKeyFromRequest, LobbyPlayer,
} from '../../../lib/game-server';
import { createInitialGameState } from '../../../lib/game/engine';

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
  try {
    const { id } = req.query;
    if (!id || typeof id !== 'string') {
      return res.status(400).json({ status: 'error', error: 'Invalid game ID' });
    }
    const token = seatTokenFromRequest(req);
    let seat: LobbyPlayer | null = null;

    const outcome = await lobbyStore.transition(
      id,
      {
        action: 'start-game',
        idempotencyKey: idempotencyKeyFromRequest(req),
        notFoundMessage: 'Lobby not found',
        authorize: (draft) => {
          seat = authenticateSeat(draft, token);
          if (!isHost(draft, seat)) {
            throw new StoreError(403, 'Only the host can start the game');
          }
        },
      },
      (draft) => {
        if (draft.gameStarted) throw new StoreError(400, 'Game already started');
        if (!draft.players || draft.players.length < 2) {
          throw new StoreError(400, `At least 2 players are required to start the game. Currently: ${draft.players?.length || 0} players`);
        }
        draft.gameStarted = true;
        draft.gameState = createInitialGameState(
          draft.players, draft.lives, draft.startFrom === 'max' ? 'max' : 'one', cryptoRng
        );
        return {
          commit: true,
          result: {
            cardsPerPlayer: draft.gameState.cartas as number,
            dealer: draft.gameState.dealer as number,
            cartaMeio: draft.gameState.carta_meio as string,
            manilha: draft.gameState.manilha as string,
          },
        };
      }
    );

    if (!outcome.duplicate) {
      const meta = outcome.result!;
      // Emit BEFORE tracking: awaiting DB tracking here kept guests on the
      // lobby screen for seconds after the host entered the game
      // (playtest round 2 — same bug class as play-card/bet).
      const io = (res.socket as any)?.server?.io;
      emitProjectedLobby(io, id, outcome.snapshot.lobby, outcome.version);
      emitProjectedState(io, id, outcome.snapshot.lobby.gameState, outcome.version, {
        source: 'game-start', immediate: true,
      });
      emitProjectedState(io, id, outcome.snapshot.lobby.gameState, outcome.version,
        { gameId: id }, 'game-started');
      void markGameAsStarted(id, {
        handNumber: 1,
        cardsPerPlayer: meta.cardsPerPlayer,
        dealerPlayerId: meta.dealer,
        middleCard: meta.cartaMeio,
        manilha: meta.manilha,
      }).catch((error) => {
        console.error('Failed to mark game as started in tracking:', error);
      });
    }

    return res.status(200).json({
      status: 'success',
      version: outcome.version,
      duplicate: outcome.duplicate,
      game_state: projectGameState(outcome.snapshot.lobby.gameState, seat!.id),
    });
  } catch (error: any) {
    if (error?.status) return res.status(error.status).json({ status: 'error', error: error.message });
    console.error('Error starting game:', error);
    return res.status(500).json({ status: 'error', error: 'Failed to start game', details: error instanceof Error ? error.message : 'Unknown error' });
  }
}
