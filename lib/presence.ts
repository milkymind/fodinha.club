// Socket presence registry (Phase 3): which seats currently have at
// least one authenticated socket in a lobby. Drives player-list
// dimming for disconnected players. Presence is transport state, not
// game state: it never enters the lobby store or bumps its version,
// and spectators (no seat token) are never registered.
//
// Multi-tab: a seat is online while ANY of its sockets is connected.
// globalThis singleton like the lobby store, so Next dev HMR / route
// module duplication can't split the registry.

type PresenceMap = Map<string, Map<number, Set<string>>>;

const globalForPresence = globalThis as typeof globalThis & {
  __fodinhaPresence?: PresenceMap;
};

const registry: PresenceMap =
  globalForPresence.__fodinhaPresence ??
  (globalForPresence.__fodinhaPresence = new Map());

/** Register a socket for a seat. Returns true if the seat came online. */
export function registerPresence(
  gameId: string,
  playerId: number,
  socketId: string
): boolean {
  let game = registry.get(gameId);
  if (!game) {
    game = new Map();
    registry.set(gameId, game);
  }
  let sockets = game.get(playerId);
  if (!sockets) {
    sockets = new Set();
    game.set(playerId, sockets);
  }
  const wasOnline = sockets.size > 0;
  sockets.add(socketId);
  return !wasOnline;
}

/** Unregister a socket. Returns true if the seat went fully offline. */
export function unregisterPresence(
  gameId: string,
  playerId: number,
  socketId: string
): boolean {
  const game = registry.get(gameId);
  const sockets = game?.get(playerId);
  if (!game || !sockets) return false;
  sockets.delete(socketId);
  if (sockets.size > 0) return false;
  game.delete(playerId);
  if (game.size === 0) registry.delete(gameId);
  return true;
}

/** Sorted ids of seats with at least one live socket in the lobby. */
export function onlinePlayerIds(gameId: string): number[] {
  const game = registry.get(gameId);
  if (!game) return [];
  return Array.from(game.keys()).sort((a, b) => a - b);
}
