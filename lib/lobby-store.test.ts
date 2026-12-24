// Lobby store unit tests. Run: npm test
// (node:test + Node >= 22 type stripping; no test-framework dependency.)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LobbyStore, StoreError, type Lobby } from './lobby-store.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function lobby(gameId = 'ABC123', overrides: Partial<Lobby> = {}): Lobby {
  return {
    gameId,
    players: [
      { id: 1, name: 'A' },
      { id: 2, name: 'B' },
    ],
    maxPlayers: 10,
    lives: 3,
    startFrom: 'one',
    gameStarted: false,
    gameState: null,
    ...overrides,
  };
}

test('create starts at version 1 and rejects a duplicate code', () => {
  const store = new LobbyStore();
  const snap = store.create(lobby());
  assert.equal(snap?.version, 1);
  assert.equal(store.create(lobby()), null);
  assert.equal(store.getSnapshot('ABC123')?.version, 1);
  assert.equal(store.getSnapshot('NOPE99'), undefined);
});

test('concurrent transitions serialize: no lost update, order preserved', async () => {
  const store = new LobbyStore();
  store.create(lobby('ABC123', { gameState: { count: 0, log: [] } }));
  const bump = (label: string, delay: number) =>
    store.transition('ABC123', { action: 'bump' }, async (draft) => {
      const seen = draft.gameState.count;
      await sleep(delay); // first caller sleeps longer; queue must still order
      draft.gameState.count = seen + 1;
      draft.gameState.log.push(label);
      return { commit: true, result: label };
    });
  const [a, b, c] = await Promise.all([bump('a', 30), bump('b', 0), bump('c', 10)]);
  assert.deepEqual([a.version, b.version, c.version], [2, 3, 4]);
  const snap = store.getSnapshot('ABC123')!;
  assert.equal(snap.lobby.gameState.count, 3);
  assert.deepEqual(snap.lobby.gameState.log, ['a', 'b', 'c']);
});

test('concurrent plays at store level: second sees first committed state', async () => {
  const store = new LobbyStore();
  store.create(
    lobby('ABC123', {
      gameStarted: true,
      gameState: { estado: 'jogando', mesa: [], turn: 1 },
    })
  );
  const play = (playerId: number) =>
    store.transition(
      'ABC123',
      { action: 'play-card', playerId },
      async (draft) => {
        await sleep(playerId === 1 ? 20 : 0);
        if (draft.gameState.turn !== playerId) {
          throw new StoreError(400, 'Not your turn to play');
        }
        draft.gameState.mesa.push([playerId, '4♣']);
        draft.gameState.turn = playerId === 1 ? 2 : 1;
        return { commit: true, result: playerId };
      }
    );
  // Both fired at once while it is player 1's turn: player 2 must be
  // evaluated against the state AFTER player 1's play commits.
  const results = await Promise.allSettled([play(1), play(2)]);
  assert.deepEqual(
    results.map((r) => r.status),
    ['fulfilled', 'fulfilled']
  );
  assert.equal(store.getSnapshot('ABC123')!.lobby.gameState.mesa.length, 2);

  // Same player twice concurrently: only the first applies.
  const dup = await Promise.allSettled([play(1), play(1)]);
  assert.deepEqual(
    dup.map((r) => r.status),
    ['fulfilled', 'rejected']
  );
  assert.equal(store.getSnapshot('ABC123')!.lobby.gameState.mesa.length, 3);
});

test('duplicate idempotency key applies once and returns duplicate', async () => {
  const store = new LobbyStore();
  store.create(lobby('ABC123', { gameState: { bets: 0 } }));
  let runs = 0;
  const bet = () =>
    store.transition(
      'ABC123',
      { action: 'make-bet', playerId: 1, idempotencyKey: 'key-12345678' },
      (draft) => {
        runs += 1;
        draft.gameState.bets += 1;
        return { commit: true, result: runs };
      }
    );
  const first = await bet();
  const second = await bet();
  assert.equal(runs, 1);
  assert.equal(first.duplicate, false);
  assert.equal(second.duplicate, true);
  assert.equal(second.version, first.version);
  assert.equal(store.getSnapshot('ABC123')!.lobby.gameState.bets, 1);
});

test('same idempotency key for a different action or player is a 409', async () => {
  const store = new LobbyStore();
  store.create(lobby());
  await store.transition(
    'ABC123',
    { action: 'make-bet', playerId: 1, idempotencyKey: 'key-12345678' },
    () => ({ commit: true, result: null })
  );
  await assert.rejects(
    store.transition(
      'ABC123',
      { action: 'play-card', playerId: 1, idempotencyKey: 'key-12345678' },
      () => ({ commit: true, result: null })
    ),
    (err: any) => err.status === 409
  );
  await assert.rejects(
    store.transition(
      'ABC123',
      { action: 'make-bet', playerId: 2, idempotencyKey: 'key-12345678' },
      () => ({ commit: true, result: null })
    ),
    (err: any) => err.status === 409
  );
});

test('authorize runs before duplicate check and failure consumes nothing', async () => {
  const store = new LobbyStore();
  store.create(lobby('ABC123', { gameState: { bets: 0 } }));
  const attempt = (authorized: boolean) =>
    store.transition(
      'ABC123',
      {
        action: 'make-bet',
        playerId: 1,
        idempotencyKey: 'key-12345678',
        authorize: () => {
          if (!authorized) throw new StoreError(403, 'Invalid seat token');
        },
      },
      (draft) => {
        draft.gameState.bets += 1;
        return { commit: true, result: null };
      }
    );
  // Failed auth: no commit, no version bump, key not consumed.
  await assert.rejects(attempt(false), (err: any) => err.status === 403);
  assert.equal(store.getSnapshot('ABC123')!.version, 1);
  const ok = await attempt(true);
  assert.equal(ok.duplicate, false);
  assert.equal(ok.version, 2);
  // Unauthenticated replay of the now-recorded key is still rejected.
  await assert.rejects(attempt(false), (err: any) => err.status === 403);
  const dup = await attempt(true);
  assert.equal(dup.duplicate, true);
  assert.equal(store.getSnapshot('ABC123')!.lobby.gameState.bets, 1);
});

test('throwing from fn aborts with no commit or version bump', async () => {
  const store = new LobbyStore();
  store.create(lobby('ABC123', { gameState: { bets: 0 } }));
  await assert.rejects(
    store.transition('ABC123', { action: 'make-bet' }, (draft) => {
      draft.gameState.bets = 99;
      throw new StoreError(400, 'bad bet');
    }),
    (err: any) => err.status === 400
  );
  const snap = store.getSnapshot('ABC123')!;
  assert.equal(snap.version, 1);
  assert.equal(snap.lobby.gameState.bets, 0);
});

test('version is monotonic and commit:false does not bump it', async () => {
  const store = new LobbyStore();
  store.create(lobby());
  const noop = await store.transition('ABC123', { action: 'advance' }, () => ({
    commit: false,
    result: false,
  }));
  assert.equal(noop.committed, false);
  assert.equal(noop.version, 1);
  const one = await store.transition('ABC123', { action: 'x' }, () => ({
    commit: true,
    result: 1,
  }));
  const two = await store.transition('ABC123', { action: 'x' }, () => 2);
  assert.deepEqual([one.version, two.version], [2, 3]);
  assert.equal(two.result, 2);
});

test('snapshots and drafts never alias internal state', async () => {
  const store = new LobbyStore();
  const created = store.create(lobby('ABC123', { gameState: { maos: { 1: ['4♣'] } } }))!;
  created.lobby.gameState.maos[1].push('3♣');
  created.lobby.players.push({ id: 3, name: 'C' });
  let retainedDraft: Lobby | null = null;
  const outcome = await store.transition('ABC123', { action: 'x' }, (draft) => {
    retainedDraft = draft;
    draft.gameState.maos[1].push('5♣');
    return { commit: true, result: null };
  });
  outcome.snapshot.lobby.gameState.maos[1].push('6♣');
  retainedDraft!.gameState.maos[1].push('7♣');
  const snap = store.getSnapshot('ABC123')!;
  assert.deepEqual(snap.lobby.gameState.maos[1], ['4♣', '5♣']);
  assert.equal(snap.lobby.players.length, 2);
});

test('delete is serialized: queued-after transitions fail, later ones 404', async () => {
  const store = new LobbyStore();
  store.create(lobby());
  const slow = store.transition('ABC123', { action: 'x' }, async (draft) => {
    await sleep(20);
    draft.lives = 5;
    return { commit: true, result: null };
  });
  const deleting = store.delete('ABC123');
  const after = store.transition('ABC123', { action: 'x' }, () => ({
    commit: true,
    result: null,
  }));
  assert.equal((await slow).version, 2); // queued before delete: still runs
  assert.equal(await deleting, true);
  await assert.rejects(after, (err: any) => err.status === 404);
  assert.equal(store.getSnapshot('ABC123'), undefined);
  await assert.rejects(
    store.transition('ABC123', { action: 'x' }, () => null),
    (err: any) => err.status === 404
  );
  assert.equal(await store.delete('ABC123'), false);
});

test('TTL sweep with injected clock: 2h active, 30min finished/empty', async () => {
  let now = 1_000_000;
  const store = new LobbyStore({ now: () => now });
  store.create(lobby('ACTIVE', { gameStarted: true, gameState: { estado: 'jogando' } }));
  store.create(lobby('FINISH', { gameStarted: true, gameState: { estado: 'terminado' } }));
  store.create(lobby('EMPTY1', { players: [] }));
  store.create(lobby('WAITING'));

  now += 31 * 60 * 1000; // 31 min idle
  assert.deepEqual(store.sweep().sort(), ['EMPTY1', 'FINISH']);
  assert.ok(store.getSnapshot('ACTIVE'));
  assert.ok(store.getSnapshot('WAITING'));

  // Activity (touch is metadata-only) extends the active lobby.
  now += 60 * 60 * 1000; // 91 min since create
  assert.equal(store.touch('ACTIVE'), true);
  assert.equal(store.getSnapshot('ACTIVE')!.version, 1); // touch: no bump
  now += 2 * 60 * 60 * 1000 - 1000; // ACTIVE idle just under 2h, WAITING way past
  assert.deepEqual(store.sweep(), ['WAITING']);
  assert.ok(store.getSnapshot('ACTIVE'));
  now += 2000; // ACTIVE now past 2h idle
  assert.deepEqual(store.sweep(), ['ACTIVE']);
  assert.equal(store.listSnapshots().length, 0);
});

test('idempotency map is bounded to the last 100 keys', async () => {
  const store = new LobbyStore();
  store.create(lobby('ABC123', { gameState: { n: 0 } }));
  for (let i = 0; i < 105; i++) {
    await store.transition(
      'ABC123',
      { action: 'x', playerId: 1, idempotencyKey: `key-${i}-padding` },
      (draft) => {
        draft.gameState.n += 1;
        return { commit: true, result: i };
      }
    );
  }
  // Oldest keys were evicted: replaying key-0 applies again...
  const replayOld = await store.transition(
    'ABC123',
    { action: 'x', playerId: 1, idempotencyKey: 'key-0-padding' },
    (draft) => {
      draft.gameState.n += 1;
      return { commit: true, result: 'old' };
    }
  );
  assert.equal(replayOld.duplicate, false);
  // ...while a recent key is still deduplicated.
  const replayRecent = await store.transition(
    'ABC123',
    { action: 'x', playerId: 1, idempotencyKey: 'key-104-padding' },
    (draft) => {
      draft.gameState.n += 1;
      return { commit: true, result: 'recent' };
    }
  );
  assert.equal(replayRecent.duplicate, true);
  assert.equal(store.getSnapshot('ABC123')!.lobby.gameState.n, 106);
});
