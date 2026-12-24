// Server-only helpers for seat authentication and per-player state
// projection. Game rules/dealing live in lib/game/engine.ts. Imported only by API routes — never by client components
// (it pulls in node:crypto).
import crypto from 'crypto';
import type { NextApiRequest } from 'next';
import { lobbyStore, StoreError } from './lobby-store';
import { advanceRoundOver, ROUND_OVER_DWELL_MS } from './game/engine';
import { onlinePlayerIds } from './presence';

export interface LobbyPlayer {
  id: number;
  name: string;
  // SHA-256 hex of the player's seat token. The raw token is returned to the
  // player exactly once (create/join) and never stored or re-sent.
  seatTokenHash?: string;
}

export interface LobbyLike {
  gameId: string;
  players: LobbyPlayer[];
  maxPlayers: number;
  lives: number;
  startFrom?: 'one' | 'max';
  gameStarted?: boolean;
  gameState?: any;
  lastUpdated?: string;
}

// ---------------------------------------------------------------------------
// Seat tokens
// ---------------------------------------------------------------------------

export function generateSeatToken(): string {
  return crypto.randomBytes(24).toString('base64url');
}

export function hashSeatToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

// Token may arrive as a header (preferred) or in the JSON body.
export function seatTokenFromRequest(req: NextApiRequest): string | null {
  const header = req.headers['x-seat-token'];
  if (typeof header === 'string' && header.length > 0) return header;
  const bodyToken = (req.body as any)?.seat_token;
  if (typeof bodyToken === 'string' && bodyToken.length > 0) return bodyToken;
  return null;
}

// Resolve the seat a token belongs to, or null. player_id from the client is
// never trusted on its own; identity comes from the token alone.
export function authenticateSeat(
  lobby: LobbyLike,
  token: string | null
): LobbyPlayer | null {
  if (!token || !lobby?.players) return null;
  const presented = Buffer.from(hashSeatToken(token), 'hex');
  for (const player of lobby.players) {
    if (!player.seatTokenHash) continue;
    const stored = Buffer.from(player.seatTokenHash, 'hex');
    if (stored.length === presented.length && crypto.timingSafeEqual(stored, presented)) {
      return player;
    }
  }
  return null;
}

export function isHost(lobby: LobbyLike, player: LobbyPlayer | null): boolean {
  return !!player && lobby.players.length > 0 && lobby.players[0].id === player.id;
}

// ---------------------------------------------------------------------------
// Per-player state projection
// ---------------------------------------------------------------------------
// The full gameState (all hands) must never leave the server. Every REST
// response and socket emission goes through projectGameState for the
// specific viewer:
//  - normal hands: viewer sees only their own cards; other hands are empty
//    arrays with sizes in `hand_counts`.
//  - one-card (forehead) hands during betting/playing: viewer sees everyone
//    ELSE's card, not their own.
//  - spectator (viewerId null): no cards at all.
// `original_maos` is server-internal and always stripped.

export function projectGameState(gameState: any, viewerId: number | null): any {
  if (!gameState) return null;
  const projected = JSON.parse(JSON.stringify(gameState));
  const maos: Record<string, string[]> = projected.maos || {};
  const handCounts: Record<string, number> = {};
  for (const pid of Object.keys(maos)) {
    handCounts[pid] = Array.isArray(maos[pid]) ? maos[pid].length : 0;
  }
  projected.hand_counts = handCounts;

  const forehead =
    projected.cartas === 1 &&
    (projected.estado === 'apostas' || projected.estado === 'jogando');

  for (const pid of Object.keys(maos)) {
    const isViewer = viewerId !== null && Number(pid) === viewerId;
    const visible = forehead ? !isViewer && viewerId !== null : isViewer;
    if (!visible) maos[pid] = [];
  }
  projected.maos = maos;
  delete projected.original_maos;
  delete projected.last_activity;
  return projected;
}

export function projectLobby(lobby: LobbyLike, viewerId: number | null): any {
  return {
    gameId: lobby.gameId,
    players: (lobby.players || []).map((p) => ({ id: p.id, name: p.name })),
    maxPlayers: lobby.maxPlayers,
    lives: lobby.lives,
    startFrom: lobby.startFrom,
    gameStarted: lobby.gameStarted || false,
    // Presence (Phase 3): seats with a live authenticated socket.
    // Transport state only; never part of the store/version.
    onlinePlayerIds: onlinePlayerIds(lobby.gameId),
    gameState: lobby.gameState ? projectGameState(lobby.gameState, viewerId) : null,
  };
}

// Emit a per-socket projected state to everyone in the game room. Sockets
// carry their authenticated playerId in socket.data (set on join-game);
// unauthenticated sockets get the spectator projection (no cards).
// `version` is the store version of the committed transition that produced
// this state; clients drop payloads older than the last one they applied.
export function emitProjectedState(
  io: any,
  gameId: string,
  gameState: any,
  version: number,
  extra: Record<string, any> = {},
  eventName: string = 'game-state-update'
): void {
  if (!io) return;
  const room = io.sockets?.adapter?.rooms?.get(gameId);
  if (!room) return;
  for (const socketId of Array.from(room as Set<string>)) {
    const socket = io.sockets.sockets.get(socketId);
    if (!socket) continue;
    const viewerId =
      typeof socket.data?.playerId === 'number' ? socket.data.playerId : null;
    socket.emit(eventName, {
      gameId,
      onlinePlayerIds: onlinePlayerIds(gameId),
      gameState: projectGameState(gameState, viewerId),
      version,
      timestamp: Date.now(),
      ...extra,
    });
  }
}

// Per-socket projected lobby (join/leave/return/start presence). Same
// version discipline as emitProjectedState.
export function emitProjectedLobby(
  io: any,
  gameId: string,
  lobby: LobbyLike,
  version: number,
  eventName: string = 'lobby-updated',
  extra: Record<string, any> = {}
): void {
  if (!io) return;
  const room = io.sockets?.adapter?.rooms?.get(gameId);
  if (!room) return;
  for (const socketId of Array.from(room as Set<string>)) {
    const socket = io.sockets.sockets.get(socketId);
    if (!socket) continue;
    const viewerId =
      typeof socket.data?.playerId === 'number' ? socket.data.playerId : null;
    socket.emit(eventName, {
      gameId,
      onlinePlayerIds: onlinePlayerIds(gameId),
      lobby: projectLobby(lobby, viewerId),
      version,
      timestamp: Date.now(),
      ...extra,
    });
  }
}

// Idempotency key: header preferred, body fallback. Optional for API
// compatibility (the client always sends one for bet/play/start/
// start-round); when present it must be 8-128 chars.
export function idempotencyKeyFromRequest(req: NextApiRequest): string | null {
  const header = req.headers['x-idempotency-key'];
  const raw =
    typeof header === 'string' && header.length > 0
      ? header
      : (req.body as any)?.idempotency_key;
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw !== 'string' || raw.length < 8 || raw.length > 128) {
    throw new StoreError(400, 'Invalid idempotency key');
  }
  return raw;
}

// Round advance is a server-side timer, not a side effect of polling:
// when a play commits into round_over, schedule the serialized
// advanceRoundOver transition just past the engine's result-reveal
// dwell (ROUND_OVER_DWELL_MS, 3.2s) so every player sees the final
// cards + winner banner before the mesa clears.
// commit:false when the engine guard says "not yet / no longer
// round_over", so a stale timer never bumps the version or double-advances.
// No-ops if the lobby was deleted or returned to lobby in the meantime.
export function scheduleRoundAdvance(io: any, gameId: string, delayMs = ROUND_OVER_DWELL_MS + 100): void {
  const timer = setTimeout(async () => {
    try {
      const outcome = await lobbyStore.transition(
        gameId,
        { action: 'advance-round' },
        (draft) => {
          if (!draft.gameState || !draft.gameStarted) {
            return { commit: false, result: false };
          }
          const advanced = advanceRoundOver(draft.gameState);
          return { commit: advanced, result: advanced };
        }
      );
      if (outcome.committed) {
        emitProjectedState(io, gameId, outcome.snapshot.lobby.gameState, outcome.version, {
          source: 'round-advance',
        });
      } else if (outcome.snapshot.lobby.gameState?.estado === 'round_over') {
        // Fired a hair early (engine dwell guard): retry shortly. Only
        // reachable while more tricks remain; hand-complete never rests
        // in round_over.
        scheduleRoundAdvance(io, gameId, 300);
      }
    } catch {
      // Lobby deleted/purged before the timer fired: nothing to advance.
    }
  }, delayMs);
  if (typeof (timer as any).unref === 'function') (timer as any).unref();
  lobbyStore.setTimer(gameId, timer);
}
