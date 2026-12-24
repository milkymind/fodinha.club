import { Server, Socket } from 'socket.io';
import { NextApiRequest, NextApiResponse } from 'next';
import { lobbyStore } from '../../lib/lobby-store';
import {
  authenticateSeat, projectGameState, projectLobby, scheduleRoundAdvance,
} from '../../lib/game-server';
import {
  registerPresence, unregisterPresence, onlinePlayerIds,
} from '../../lib/presence';

// Socket.IO is push-only (Phase 2 transport lane): REST is authoritative
// for every mutation (create/join/start/start-round/bet/play/leave/
// return-to-lobby) and broadcasts the committed, versioned, per-player
// projected state. The socket layer only handles authenticated room
// join/leave and presence. There are deliberately NO socket handlers for
// bets/plays/game-start — a forged emit changes and broadcasts nothing.
const SocketHandler = (req: NextApiRequest, res: NextApiResponse) => {
  if ((res.socket as any).server?.io) {
    res.end();
    return;
  }

  const io = new Server((res.socket as any).server, {
    path: '/api/socket',
    addTrailingSlash: false,
    cors: { origin: '*', methods: ['GET', 'POST'] },
    transports: ['websocket', 'polling'],
    allowUpgrades: true,
    pingTimeout: 25000,
    pingInterval: 10000,
  });
  (res.socket as any).server.io = io;

  const emitPresence = (gameId: string) => {
    io.to(gameId).emit('presence-update', {
      gameId,
      onlinePlayerIds: onlinePlayerIds(gameId),
      timestamp: Date.now(),
    });
  };

  io.on('connection', (socket: Socket) => {
    socket.on('join-game', async (payload: any) => {
      try {
        const { gameId, playerId, playerName, userId, seatToken } = payload || {};
        if (typeof gameId !== 'string' || !gameId) return;

        const snapshot = lobbyStore.getSnapshot(gameId);
        const seat = snapshot ? authenticateSeat(snapshot.lobby, seatToken || null) : null;
        const authenticated = !!seat && seat.id === playerId;
        const alreadyJoined =
          socket.data.gameId === gameId &&
          socket.data.playerId === (authenticated ? seat!.id : undefined) &&
          socket.rooms.has(gameId);

        if (socket.data.gameId && socket.data.gameId !== gameId) {
          if (typeof socket.data.playerId === 'number') {
            unregisterPresence(socket.data.gameId, socket.data.playerId, socket.id);
            emitPresence(socket.data.gameId);
          }
          await socket.leave(socket.data.gameId);
        } else if (
          socket.data.gameId === gameId &&
          typeof socket.data.playerId === 'number' &&
          (!authenticated || seat!.id !== socket.data.playerId)
        ) {
          // Same room, seat lost/changed (e.g. token no longer valid):
          // drop the old seat's presence for this socket.
          unregisterPresence(gameId, socket.data.playerId, socket.id);
        }
        socket.data.gameId = gameId;
        if (authenticated) {
          socket.data.playerId = seat!.id;
          socket.data.playerName = playerName;
          socket.data.userId = userId;
        } else {
          // Spectator: projected state with no cards, no presence broadcasts.
          delete socket.data.playerId;
          delete socket.data.userId;
        }
        await socket.join(gameId);
        if (authenticated) {
          registerPresence(gameId, seat!.id, socket.id);
        }

        if (authenticated && userId && !String(userId).startsWith('guest_') && userId !== 'anonymous') {
          import('../../lib/gameTracking').then(({ markPlayerReconnected }) => {
            markPlayerReconnected(gameId, userId).catch((error: any) =>
              console.error('Error marking player as connected:', error));
          });
        }

        // Immediate projected snapshot (this is also the reconnect path:
        // rejoin with seat token -> current state + version).
        if (snapshot) {
          const viewerId = authenticated ? seat!.id : null;
          socket.emit('lobby-updated', {
            gameId,
            onlinePlayerIds: onlinePlayerIds(gameId),
            lobby: projectLobby(snapshot.lobby, viewerId),
            version: snapshot.version,
            timestamp: Date.now(),
          });
          if (snapshot.lobby.gameState) {
            socket.emit('game-state-update', {
              gameId,
              onlinePlayerIds: onlinePlayerIds(gameId),
              gameState: projectGameState(snapshot.lobby.gameState, viewerId),
              version: snapshot.version,
              immediate: true,
              timestamp: Date.now(),
            });
            if (snapshot.lobby.gameState.estado === 'round_over') {
              scheduleRoundAdvance(io, gameId);
            }
          }
        }

        if (authenticated && !alreadyJoined) {
          socket.to(gameId).emit('player-joined', { playerId: seat!.id, playerName });
        }
        // Presence for everyone in the room, joiner included (a
        // spectator join only refreshes the spectator's own view).
        if (authenticated) {
          emitPresence(gameId);
        } else {
          socket.emit('presence-update', {
            gameId,
            onlinePlayerIds: onlinePlayerIds(gameId),
            timestamp: Date.now(),
          });
        }
      } catch (error) {
        console.error('Error in join-game:', error);
        socket.emit('action-error', { error: 'Failed to join game' });
      }
    });

    socket.on('leave-game', async (payload: any) => {
      const { gameId, playerId } = payload || {};
      if (socket.data.playerId !== playerId || socket.data.gameId !== gameId) return;
      await socket.leave(gameId);
      unregisterPresence(gameId, playerId, socket.id);
      emitPresence(gameId);
      delete socket.data.playerId;
      delete socket.data.gameId;
      delete socket.data.userId;
      socket.to(gameId).emit('player-left', { playerId, gameId });
    });

    socket.on('disconnect', () => {
      const { gameId, playerId, userId } = socket.data || {};
      if (typeof playerId !== 'number' || !gameId) return;
      if (userId && !String(userId).startsWith('guest_') && userId !== 'anonymous') {
        import('../../lib/gameTracking').then(({ markPlayerDisconnected }) => {
          markPlayerDisconnected(gameId, userId).catch((error: any) =>
            console.error('Error marking player as disconnected:', error));
        });
      }
      unregisterPresence(gameId, playerId, socket.id);
      emitPresence(gameId);
      socket.to(gameId).emit('player-disconnected', {
        gameId, playerId, userId, reason: 'socket_disconnect', timestamp: Date.now(),
      });
    });
  });

  res.end();
};

export default SocketHandler;
