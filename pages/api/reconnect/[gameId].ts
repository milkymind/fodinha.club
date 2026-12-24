import type { NextApiRequest, NextApiResponse } from 'next';
import { dbEnabled } from '../../../lib/db';
import { safeClerkUserId, clerkServerEnabled } from '../../../lib/clerk-server';
import { lobbyStore } from '../../../lib/lobby-store';
import { canUserReconnect, markPlayerReconnected } from '../../../lib/gameTracking';
import { authenticateSeat, seatTokenFromRequest, projectGameState, projectLobby } from '../../../lib/game-server';

// Snapshot read. A valid seat token reconnects guests and signed-in
// players alike (no DB needed); the Clerk + tracking-DB path remains for
// signed-in users without their seat token.
export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'POST') {
    return res.status(405).json({ status: 'error', error: 'Method not allowed' });
  }
  try {
    const { gameId } = req.query;
    if (!gameId || typeof gameId !== 'string') {
      return res.status(400).json({ status: 'error', error: 'Game ID is required' });
    }
    const snapshot = lobbyStore.getSnapshot(gameId);
    if (!snapshot) {
      return res.status(404).json({ status: 'error', error: 'Game not found' });
    }
    const lobby = snapshot.lobby;

    const seat = authenticateSeat(lobby, seatTokenFromRequest(req));
    if (seat) {
      lobbyStore.touch(gameId);
      const io = (res.socket as any)?.server?.io;
      io?.to(gameId).emit('player-reconnected', {
        playerId: seat.id, playerName: seat.name,
        version: snapshot.version, timestamp: Date.now(),
      });
      return res.status(200).json({
        status: 'success',
        message: 'Successfully reconnected to game',
        version: snapshot.version,
        gameState: projectGameState(lobby.gameState, seat.id),
        lobby: projectLobby(lobby, seat.id),
        playerId: seat.id,
        playerName: seat.name,
        gameStatus: lobby.gameStarted ? 'active' : 'waiting',
      });
    }

    if (!dbEnabled) {
      return res.status(503).json({ status: 'error', error: 'Reconnection tracking not configured' });
    }
    if (!clerkServerEnabled) {
      return res.status(503).json({ status: 'error', error: 'Authentication is not configured on this server' });
    }
    const clerkUserId = safeClerkUserId(req);
    if (!clerkUserId) {
      return res.status(401).json({ status: 'error', error: 'Authentication required for reconnection' });
    }
    const reconnectCheck = await canUserReconnect(clerkUserId, gameId);
    if (!reconnectCheck.canReconnect) {
      return res.status(403).json({
        status: 'error',
        error: 'Cannot reconnect to this game',
        reason: reconnectCheck.gameStatus === 'completed'
          ? 'Game has ended'
          : 'You were not a participant in this game',
      });
    }
    await markPlayerReconnected(gameId, clerkUserId);
    const io = (res.socket as any)?.server?.io;
    io?.to(gameId).emit('player-reconnected', {
      userId: clerkUserId,
      playerId: reconnectCheck.participant.playerId,
      playerName: reconnectCheck.participant.playerName,
      version: snapshot.version, timestamp: Date.now(),
    });
    return res.status(200).json({
      status: 'success',
      message: 'Successfully reconnected to game',
      version: snapshot.version,
      gameState: projectGameState(lobby.gameState, reconnectCheck.participant.playerId),
      lobby: projectLobby(lobby, reconnectCheck.participant.playerId),
      playerId: reconnectCheck.participant.playerId,
      playerName: reconnectCheck.participant.playerName,
      gameStatus: lobby.gameStarted ? 'active' : 'waiting',
    });
  } catch (error) {
    console.error('Error in reconnection API:', error);
    return res.status(500).json({
      status: 'error', error: 'Failed to reconnect to game',
      details: error instanceof Error ? error.message : 'Unknown error',
    });
  }
}
