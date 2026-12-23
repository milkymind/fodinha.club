// Client-side seat token storage. The token is issued once by
// create-game/join-game and proves which seat this browser owns; it is
// sent as the x-seat-token header on API calls and in the socket
// join-game payload. Persisting it lets a page refresh rejoin the
// same seat instead of creating a new player.

export interface SavedSeat {
  gameId: string;
  playerId: number;
  seatToken: string;
  playerName?: string;
}

const KEY = 'fodinha_seat';

export function saveSeat(seat: SavedSeat): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(seat));
  } catch {
    // storage unavailable (private mode etc.) — seat just won't persist
  }
}

export function loadSeat(): SavedSeat | null {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (
      parsed &&
      typeof parsed.gameId === 'string' &&
      typeof parsed.playerId === 'number' &&
      typeof parsed.seatToken === 'string'
    ) {
      return parsed as SavedSeat;
    }
    return null;
  } catch {
    return null;
  }
}

export function clearSeat(): void {
  try {
    localStorage.removeItem(KEY);
  } catch {
    // ignore
  }
}

export function seatTokenFor(gameId: string): string | null {
  const seat = loadSeat();
  return seat && seat.gameId === gameId ? seat.seatToken : null;
}

export function seatHeaders(gameId: string): Record<string, string> {
  const token = seatTokenFor(gameId);
  return token ? { 'x-seat-token': token } : {};
}

// ---------------------------------------------------------------------------
// Idempotency keys for REST mutations. The server applies a given key at
// most once per lobby, so a double-click or retry of the SAME intended
// action must reuse its key, while the next distinct action needs a fresh
// one. pendingIdempotencyKey(signature) returns the in-flight key for that
// action signature (creating one if needed); clear it once a response —
// success or error status — comes back. On a network failure (no response,
// outcome unknown) keep the key so the manual retry is still the same
// intended action. Signatures should include hand/round context so a
// kept key can never swallow a later legitimate repeat.
const pendingKeys = new Map<string, string>();

export function newIdempotencyKey(): string {
  const c: any = typeof crypto !== 'undefined' ? crypto : null;
  if (c?.randomUUID) return c.randomUUID();
  return `key-${Date.now()}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`;
}

export function pendingIdempotencyKey(signature: string): string {
  let key = pendingKeys.get(signature);
  if (!key) {
    key = newIdempotencyKey();
    pendingKeys.set(signature, key);
  }
  return key;
}

export function clearPendingIdempotencyKey(signature: string): void {
  pendingKeys.delete(signature);
}
