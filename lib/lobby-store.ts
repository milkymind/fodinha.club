// In-process, serialized, versioned lobby store (Phase 2).
//
// This replaces the old lowdb "persistent-store": production was already
// RAM-only (lowdb Memory adapter), so this makes the stance explicit —
// one Node process owns all live lobbies, a restart/deploy/sleep wipes
// them, and exactly one instance may run. See README "Persistence".
//
// Guarantees:
//  - Every mutation runs inside a per-lobby promise queue on a deep-cloned
//    draft, so concurrent transitions can never lose each other's writes
//    (no whole-lobby read-modify-write races, no random write delay).
//  - Internal state is never handed out by reference: snapshots and drafts
//    are structuredClone()s, and a committed draft is cloned again so a
//    caller retaining the draft cannot mutate stored state.
//  - `version` starts at 1 on create and increments once per committed
//    transition. Clients ignore payloads with an older version; GETs use
//    it for ETags.
//  - Idempotency keys (bounded, last 100 per lobby) make a retried action
//    apply at most once. Authorization runs inside the queue BEFORE the
//    duplicate check, so a duplicate can never be replayed unauthenticated.
//  - TTL sweep: finished or empty lobbies expire after 30 min of
//    inactivity, everything else after 2 h. The singleton sweeps every
//    5 min on an unref'd interval; tests inject a clock.

export interface LobbyPlayer {
  id: number;
  name: string;
  seatTokenHash?: string;
}

export interface Lobby {
  gameId: string;
  players: LobbyPlayer[];
  maxPlayers: number;
  lives: number;
  startFrom?: 'one' | 'max';
  gameStarted?: boolean;
  gameState?: any;
  lastUpdated?: string;
  lastPlayerCleanup?: string;
}

export interface LobbySnapshot {
  lobby: Lobby;
  version: number;
  createdAt: number;
  lastActivityAt: number;
}

export class StoreError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = 'StoreError';
    this.status = status;
  }
}

export interface TransitionOptions {
  action: string;
  idempotencyKey?: string | null;
  playerId?: number | null;
  // Runs inside the queue on the draft, before the idempotency check.
  // Throw a StoreError (or any error with .status) to abort with no commit.
  authorize?: (draft: Lobby) => void | Promise<void>;
  notFoundMessage?: string;
}

export type TransitionFn<T> = (
  draft: Lobby
) =>
  | { commit?: boolean; result: T }
  | T
  | Promise<{ commit?: boolean; result: T } | T>;

export interface TransitionOutcome<T> {
  duplicate: boolean;
  committed: boolean;
  version: number;
  snapshot: LobbySnapshot;
  result: T | undefined;
}

interface IdempotencyRecord {
  action: string;
  playerId: number | null;
  version: number;
  at: number;
}

interface Entry {
  lobby: Lobby;
  version: number;
  createdAt: number;
  lastActivityAt: number;
  queue: Promise<void>;
  idempotency: Map<string, IdempotencyRecord>;
  timer: any;
  deleted: boolean;
}

export interface LobbyStoreOptions {
  now?: () => number;
  activeTtlMs?: number;
  finishedTtlMs?: number;
  emptyTtlMs?: number;
  maxIdempotencyKeys?: number;
  // null/undefined = no background sweep (tests); singleton passes 5 min.
  sweepIntervalMs?: number | null;
}

const clone = <T,>(value: T): T =>
  typeof (globalThis as any).structuredClone === 'function'
    ? (globalThis as any).structuredClone(value)
    : JSON.parse(JSON.stringify(value));

export class LobbyStore {
  private entries = new Map<string, Entry>();
  private now: () => number;
  private activeTtlMs: number;
  private finishedTtlMs: number;
  private emptyTtlMs: number;
  private maxIdempotencyKeys: number;

  constructor(options: LobbyStoreOptions = {}) {
    this.now = options.now || (() => Date.now());
    this.activeTtlMs = options.activeTtlMs ?? 2 * 60 * 60 * 1000;
    this.finishedTtlMs = options.finishedTtlMs ?? 30 * 60 * 1000;
    this.emptyTtlMs = options.emptyTtlMs ?? 30 * 60 * 1000;
    this.maxIdempotencyKeys = options.maxIdempotencyKeys ?? 100;
    if (options.sweepIntervalMs) {
      const interval = setInterval(() => this.sweep(), options.sweepIntervalMs);
      if (typeof (interval as any).unref === 'function') (interval as any).unref();
    }
  }

  private snapshotOf(entry: Entry): LobbySnapshot {
    return {
      lobby: clone(entry.lobby),
      version: entry.version,
      createdAt: entry.createdAt,
      lastActivityAt: entry.lastActivityAt,
    };
  }

  // Atomic create: returns null if the code is taken, so create-game can
  // retry with a fresh code without a check-then-write race.
  create(lobby: Lobby): LobbySnapshot | null {
    if (!lobby?.gameId || this.entries.has(lobby.gameId)) return null;
    const now = this.now();
    const entry: Entry = {
      lobby: clone(lobby),
      version: 1,
      createdAt: now,
      lastActivityAt: now,
      queue: Promise.resolve(),
      idempotency: new Map(),
      timer: null,
      deleted: false,
    };
    this.entries.set(lobby.gameId, entry);
    return this.snapshotOf(entry);
  }

  getSnapshot(gameId: string): LobbySnapshot | undefined {
    const entry = this.entries.get(gameId);
    if (!entry || entry.deleted) return undefined;
    return this.snapshotOf(entry);
  }

  listSnapshots(): LobbySnapshot[] {
    return Array.from(this.entries.values())
      .filter((entry) => !entry.deleted)
      .map((entry) => this.snapshotOf(entry));
  }

  // Metadata-only activity bump: no version change, no state change.
  touch(gameId: string): boolean {
    const entry = this.entries.get(gameId);
    if (!entry || entry.deleted) return false;
    entry.lastActivityAt = this.now();
    return true;
  }

  setTimer(gameId: string, timer: any): void {
    const entry = this.entries.get(gameId);
    if (!entry) return;
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = timer;
  }

  clearTimer(gameId: string): void {
    const entry = this.entries.get(gameId);
    if (entry?.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
  }

  private enqueue<R>(entry: Entry, run: () => Promise<R> | R): Promise<R> {
    const result = entry.queue.then(run);
    entry.queue = result.then(
      () => undefined,
      () => undefined
    );
    return result;
  }

  // Serialized delete: transitions queued before it still run; anything
  // queued after it fails cleanly with 404.
  delete(gameId: string): Promise<boolean> {
    const entry = this.entries.get(gameId);
    if (!entry) return Promise.resolve(false);
    return this.enqueue(entry, () => {
      if (entry.deleted) return false;
      entry.deleted = true;
      if (entry.timer) clearTimeout(entry.timer);
      entry.timer = null;
      if (this.entries.get(gameId) === entry) this.entries.delete(gameId);
      return true;
    });
  }

  async transition<T>(
    gameId: string,
    options: TransitionOptions,
    fn: TransitionFn<T>
  ): Promise<TransitionOutcome<T>> {
    const entry = this.entries.get(gameId);
    if (!entry) {
      throw new StoreError(404, options.notFoundMessage || 'Lobby not found');
    }
    return this.enqueue(entry, async () => {
      if (entry.deleted || this.entries.get(gameId) !== entry) {
        throw new StoreError(404, options.notFoundMessage || 'Lobby not found');
      }

      const draft = clone(entry.lobby);

      // Auth first, inside the queue, before any duplicate replay.
      if (options.authorize) await options.authorize(draft);

      const key = options.idempotencyKey || null;
      if (key) {
        const prior = entry.idempotency.get(key);
        if (prior) {
          if (
            prior.action !== options.action ||
            prior.playerId !== (options.playerId ?? null)
          ) {
            throw new StoreError(
              409,
              'Idempotency key already used for a different action'
            );
          }
          return {
            duplicate: true,
            committed: false,
            version: entry.version,
            snapshot: this.snapshotOf(entry),
            result: undefined,
          };
        }
      }

      const raw = await fn(draft);
      const wrapped =
        raw !== null &&
        typeof raw === 'object' &&
        ('commit' in (raw as any) || 'result' in (raw as any));
      const commit = wrapped ? (raw as any).commit !== false : true;
      const result = (wrapped ? (raw as any).result : raw) as T;

      if (!commit) {
        return {
          duplicate: false,
          committed: false,
          version: entry.version,
          snapshot: this.snapshotOf(entry),
          result,
        };
      }

      entry.lobby = clone(draft);
      entry.version += 1;
      entry.lastActivityAt = this.now();
      if (key) {
        entry.idempotency.set(key, {
          action: options.action,
          playerId: options.playerId ?? null,
          version: entry.version,
          at: entry.lastActivityAt,
        });
        while (entry.idempotency.size > this.maxIdempotencyKeys) {
          const oldest = entry.idempotency.keys().next().value;
          if (oldest === undefined) break;
          entry.idempotency.delete(oldest);
        }
      }
      return {
        duplicate: false,
        committed: true,
        version: entry.version,
        snapshot: this.snapshotOf(entry),
        result,
      };
    });
  }

  // Remove lobbies idle past their TTL. Returns the removed game ids.
  sweep(now: number = this.now()): string[] {
    const removed: string[] = [];
    for (const [gameId, entry] of Array.from(this.entries.entries())) {
      const idleMs = now - entry.lastActivityAt;
      const finished = entry.lobby.gameState?.estado === 'terminado';
      const empty = !entry.lobby.players || entry.lobby.players.length === 0;
      const ttl = finished
        ? this.finishedTtlMs
        : empty
          ? this.emptyTtlMs
          : this.activeTtlMs;
      if (idleMs > ttl) {
        entry.deleted = true;
        if (entry.timer) clearTimeout(entry.timer);
        entry.timer = null;
        this.entries.delete(gameId);
        removed.push(gameId);
      }
    }
    return removed;
  }
}

// Singleton on globalThis so Next dev HMR / module duplication cannot
// fork the store into two maps.
const globalRef = globalThis as any;
export const lobbyStore: LobbyStore =
  globalRef.__fodinhaLobbyStore ||
  (globalRef.__fodinhaLobbyStore = new LobbyStore({
    sweepIntervalMs: 5 * 60 * 1000,
  }));
