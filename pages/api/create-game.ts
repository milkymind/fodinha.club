import type { NextApiRequest, NextApiResponse } from 'next';
import { lobbyStore } from '../../lib/lobby-store';
import { generateSeatToken, hashSeatToken, projectLobby } from '../../lib/game-server';
import { createGameSchema, validateRequest, CreateGameRequest } from '../../lib/validation';
import { createGameRecord, addPlayerToGame } from '../../lib/gameTracking';
import { safeClerkUserId } from '../../lib/clerk-server';

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'POST') {
    return res.status(405).json({ status: 'error', error: 'Method not allowed' });
  }

  try {
    const bodyValidation = validateRequest(createGameSchema, req.body);
    if (!bodyValidation.success) {
      return res.status(400).json({ status: 'error', error: bodyValidation.error });
    }
    const { player_name, lives, start_from } = bodyValidation.data as CreateGameRequest;

    const startFromSetting: 'one' | 'max' = start_from === 'max' ? 'max' : 'one';

    // Atomic code allocation: store.create returns null on collision, so a
    // new lobby can never silently overwrite a live one (no check-then-write).
    let created = null;
    let seatToken = '';
    for (let attempt = 0; attempt < 20 && !created; attempt++) {
      const candidate = Math.random().toString(36).substring(2, 8).toUpperCase();
      seatToken = generateSeatToken();
      created = lobbyStore.create({
        gameId: candidate,
        players: [{ id: 1, name: player_name, seatTokenHash: hashSeatToken(seatToken) }],
        maxPlayers: 10,
        lives,
        startFrom: startFromSetting,
        gameStarted: false,
        gameState: null,
      });
    }
    if (!created) {
      return res.status(500).json({ status: 'error', error: 'Failed to create game - could not allocate a game code' });
    }
    const gameId = created.lobby.gameId;

    // Fire-and-forget: awaiting DB tracking here delayed lobby creation
    // (and, in play/bet routes, opponents' screens) by seconds.
    void (async () => {
      try {
        // Clerk identity is only needed for tracking; resolving it here
        // keeps any first-call JWKS latency off the create response.
        const clerkUserId = safeClerkUserId(req);
        const hostUserId = clerkUserId || `guest_${Date.now()}_${Math.random().toString(36).substring(7)}`;
        await createGameRecord({ gameId, hostUserId, maxPlayers: 10, initialLives: lives, startFrom: startFromSetting });
        await addPlayerToGame(gameId, hostUserId, 1, player_name);
      } catch (error) {
        console.error('Failed to create game tracking record:', error);
      }
    })();

    return res.status(200).json({
      status: 'success',
      game_id: gameId,
      player_id: 1,
      seat_token: seatToken,
      version: created.version,
      lobby: projectLobby(created.lobby, 1),
    });
  } catch (error) {
    console.error('Error creating game:', error);
    return res.status(500).json({ status: 'error', error: 'Failed to create game - server error' });
  }
}
