// Engine unit tests. Run: npm test
// (node:test + Node >= 22 type stripping; no test-framework dependency.)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  type GameState,
  advanceRoundOver,
  applyBet,
  applyPlay,
  createInitialGameState,
  dealHand,
  getCardStrength,
  manilhaFor,
  maxCardsPerPlayer,
  nextHandSize,
  resolveTrick,
  validateBet,
} from './engine.ts';

// Deterministic RNG for deal/dealer tests.
function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function baseState(overrides: Partial<GameState> = {}): GameState {
  return {
    players: [1, 2, 3],
    player_names: { 1: 'A', 2: 'B', 3: 'C' },
    vidas: { 1: 3, 2: 3, 3: 3 },
    estado: 'jogando',
    manilha: 'Q',
    maos: { 1: [], 2: [], 3: [] },
    palpites: {},
    initial_lives: 3,
    current_round: 1,
    current_hand: 1,
    current_player_idx: 0,
    ordem_jogada: [1, 2, 3],
    multiplicador: 1,
    soma_palpites: 0,
    mesa: [],
    vitorias: { 1: 0, 2: 0, 3: 0 },
    dealer: 3,
    first_player: 1,
    cartas: 3,
    eliminados: [],
    cards_played_this_round: 0,
    ...overrides,
  };
}

// --- Part A: final-trick pair cancellation (Matheus's ruling) -------------

test('final trick: 3-of-a-kind only -> first two cancel, third wins', () => {
  const r = resolveTrick([[1, '7♣'], [2, '7♥'], [3, '7♠']], 'Q', true);
  assert.equal(r.winner, 3);
  assert.equal(r.isTie, false);
  assert.deepEqual(r.cancelled, [[1, '7♣'], [2, '7♥']]);
  assert.deepEqual(r.remaining, [[3, '7♠']]);
});

test('final trick: pair + higher single -> single wins', () => {
  const r = resolveTrick([[1, '7♣'], [2, '7♥'], [3, '3♦']], 'Q', true);
  assert.equal(r.winner, 3);
  assert.deepEqual(r.cancelled, [[1, '7♣'], [2, '7♥']]);
});

test('final trick: pair + lower single -> single still wins (only live card)', () => {
  const r = resolveTrick([[1, 'K♣'], [2, 'K♥'], [3, '4♦']], 'Q', true);
  assert.equal(r.winner, 3);
});

test('final trick: all cancel -> suit tiebreak among highest-strength cancelled', () => {
  // 3s are highest strength; ♣ beats ♦ even though 7♥ has a higher suit
  // than 3♦ (strength first, then suit).
  const r = resolveTrick([[1, '3♦'], [2, '3♣'], [3, '7♥'], [4, '7♠']], 'Q', true);
  assert.equal(r.winner, 2);
  assert.equal(r.resolvedByTiebreaker, true);
  assert.equal(r.remaining.length, 0);
});

test('final trick: 3-of-a-kind + higher card -> higher card wins', () => {
  const r = resolveTrick([[1, '7♣'], [2, '7♥'], [3, '7♠'], [4, '3♦']], 'Q', true);
  assert.equal(r.winner, 4);
  assert.deepEqual(r.remaining, [[3, '7♠'], [4, '3♦']]);
});

test('non-final trick: 3-of-a-kind unchanged (third stays, wins)', () => {
  const r = resolveTrick([[1, '7♣'], [2, '7♥'], [3, '7♠']], 'Q', false);
  assert.equal(r.winner, 3);
  assert.equal(r.isTie, false);
});

test('non-final trick: pair only -> tie, no winner', () => {
  const r = resolveTrick([[1, '7♣'], [2, '7♥']], 'Q', false);
  assert.equal(r.winner, null);
  assert.equal(r.isTie, true);
});

test('final trick via applyPlay: third of a kind collects accumulated pot', () => {
  const state = baseState({
    cartas: 1,
    current_round: 1,
    multiplicador: 2,
    maos: { 1: ['7♣'], 2: ['7♥'], 3: ['7♠'] },
    original_maos: { 1: ['7♣'], 2: ['7♥'], 3: ['7♠'] },
    palpites: { 1: 0, 2: 0, 3: 1 },
  });
  applyPlay(state, 1, 0);
  applyPlay(state, 2, 0);
  const r = applyPlay(state, 3, 0);
  assert.equal(r.ok, true);
  if (r.ok) {
    assert.equal(r.winner, 3);
    assert.equal(r.handComplete, true);
  }
  assert.equal(state.vitorias[3], 2); // pot of 2, not 1
  assert.equal(state.multiplicador, 1);
  assert.equal(state.estado, 'aguardando');
  assert.deepEqual(state.vidas, { 1: 3, 2: 3, 3: 2 }); // |1-2| = 1 life lost
});

// --- Manilha ---------------------------------------------------------------

test('manilha: next value after flipped card, wraps 3 -> 4', () => {
  assert.equal(manilhaFor('7♦'), 'Q');
  assert.equal(manilhaFor('3♣'), '4');
  assert.equal(manilhaFor('Q♥'), 'J');
});

test('manilha ranking: beats 3, suit order ♣>♥>♠>♦, manilhas never cancel', () => {
  assert.ok(getCardStrength('Q♦', 'Q') > getCardStrength('3♣', 'Q'));
  assert.ok(getCardStrength('Q♣', 'Q') > getCardStrength('Q♥', 'Q'));
  assert.ok(getCardStrength('Q♥', 'Q') > getCardStrength('Q♠', 'Q'));
  assert.ok(getCardStrength('Q♠', 'Q') > getCardStrength('Q♦', 'Q'));
  const r = resolveTrick([[1, 'Q♥'], [2, 'Q♣']], 'Q', false);
  assert.equal(r.winner, 2);
  assert.equal(r.cancelled.length, 0);
});

// --- Betting ---------------------------------------------------------------

test('last bettor cannot make total equal cartas; others can', () => {
  const state = baseState({
    estado: 'apostas',
    cartas: 2,
    ordem_jogada: [1, 2],
    players: [1, 2],
    current_player_idx: 0,
    palpites: {},
  });
  assert.equal(validateBet(state, 1, 2).ok, true); // not last: total may reach 2
  applyBet(state, 1, 1);
  const blocked = validateBet(state, 2, 1); // 1+1 = 2 = cartas
  assert.equal(blocked.ok, false);
  assert.equal(validateBet(state, 2, 0).ok, true);
  assert.equal(validateBet(state, 2, 2).ok, true);
  const done = applyBet(state, 2, 0);
  assert.equal(done.allBet, true);
  assert.equal(state.estado, 'jogando');
  assert.equal(state.current_player_idx, 0);
  assert.equal(state.soma_palpites, 1);
});

test('bet validation: turn, range, integer', () => {
  const state = baseState({ estado: 'apostas', cartas: 3 });
  assert.equal(validateBet(state, 2, 1).ok, false); // not their turn
  assert.equal(validateBet(state, 1, 4).ok, false); // above cartas
  assert.equal(validateBet(state, 1, -1).ok, false);
  assert.equal(validateBet(state, 1, 1.5).ok, false);
  assert.equal(validateBet(state, 1, 3).ok, true);
});

// --- Wave / deal -----------------------------------------------------------

test('wave: 1 up to max, back down to 1, repeats', () => {
  const max = maxCardsPerPlayer(10); // 4
  assert.equal(max, 4);
  let cartas: number | undefined = undefined;
  let direction: 'up' | 'down' = 'up';
  const seq: number[] = [];
  for (let i = 0; i < 9; i++) {
    const sized = nextHandSize(cartas, direction, 'one', max);
    cartas = sized.cartas;
    direction = sized.direction;
    seq.push(cartas);
  }
  assert.deepEqual(seq, [1, 2, 3, 4, 3, 2, 1, 2, 3]);
});

test('wave: startFrom max starts at max going down', () => {
  const sized = nextHandSize(undefined, 'down', 'max', 10);
  assert.deepEqual(sized, { cartas: 10, direction: 'down' });
  assert.deepEqual(nextHandSize(10, 'down', 'max', 10), { cartas: 9, direction: 'down' });
});

test('middle-card deal: 4x10 and 2x20 even, all 40 cards unique, flipped card dealt', () => {
  for (const [players, cartas] of [[[1, 2, 3, 4], 10], [[1, 2], 20]] as const) {
    const dealt = dealHand([...players], cartas, mulberry32(42));
    const all = players.flatMap((pid) => dealt.hands[pid]);
    assert.equal(all.length, 40);
    assert.equal(new Set(all).size, 40);
    for (const pid of players) assert.equal(dealt.hands[pid].length, cartas);
    assert.equal(all.filter((c) => c === dealt.cartaMeio).length, 1);
    assert.equal(dealt.middleCardWorkaround.used, true);
    assert.equal(dealt.manilha, manilhaFor(dealt.cartaMeio));
  }
});

test('normal deal: flipped card not in any hand', () => {
  const dealt = dealHand([1, 2, 3, 4], 9, mulberry32(7));
  const all = [1, 2, 3, 4].flatMap((pid) => dealt.hands[pid]);
  assert.equal(all.length, 36);
  assert.equal(new Set(all).size, 36);
  assert.ok(!all.includes(dealt.cartaMeio));
  assert.equal(dealt.middleCardWorkaround.used, false);
});

// --- Multiplier pot + elimination (full applyPlay sequence) ----------------

test('multiplier: tie, tie, win collects pot of 3; elimination ends game', () => {
  const state = baseState({
    players: [1, 2],
    player_names: { 1: 'A', 2: 'B' },
    vidas: { 1: 1, 2: 3 },
    maos: { 1: ['5♣', '6♣', '4♦'], 2: ['5♥', '6♥', '7♦'] },
    palpites: { 1: 0, 2: 1 },
    ordem_jogada: [1, 2],
    vitorias: { 1: 0, 2: 0 },
    dealer: 2,
    first_player: 1,
  });
  const t0 = 1_000_000;

  // Trick 1: 5s cancel -> tie, pot 2, last player (2) leads next.
  applyPlay(state, 1, 0, t0);
  let r = applyPlay(state, 2, 0, t0);
  assert.equal(r.ok && r.isTie, true);
  assert.equal(state.multiplicador, 2);
  assert.equal(state.estado, 'round_over');
  assert.equal(advanceRoundOver(state, t0 + 3199), false); // reveal dwell not elapsed
  assert.equal(advanceRoundOver(state, t0 + 3200), true);
  assert.deepEqual(state.ordem_jogada, [2, 1]);
  assert.equal(state.current_round, 2);

  // Trick 2: 6s cancel -> tie, pot 3, last player (1) leads final trick.
  applyPlay(state, 2, 0, t0 + 3200);
  r = applyPlay(state, 1, 0, t0 + 3200);
  assert.equal(r.ok && r.isTie, true);
  assert.equal(state.multiplicador, 3);
  assert.equal(advanceRoundOver(state, t0 + 6400), true);
  assert.deepEqual(state.ordem_jogada, [1, 2]);

  // Final trick: 7 beats 4 -> player 2 collects the whole pot of 3.
  applyPlay(state, 1, 0, t0 + 6400);
  r = applyPlay(state, 2, 0, t0 + 6400);
  assert.equal(r.ok && r.winner, 2);
  assert.equal(state.vitorias[2], 3);
  assert.equal(state.vitorias[1], 0);
  assert.equal(state.multiplicador, 1);
  // Scoring: p1 bet 0 won 0 -> loses 0; p2 bet 1 won 3 -> loses 2.
  assert.equal(state.vidas[1], 1);
  assert.equal(state.vidas[2], 1);
  assert.equal(state.estado, 'aguardando');
});

test('elimination: any player at <=0 lives ends the game (PR15 rule)', () => {
  const state = baseState({
    players: [1, 2],
    vidas: { 1: 1, 2: 3 },
    cartas: 1,
    current_round: 1,
    maos: { 1: ['4♦'], 2: ['7♦'] },
    original_maos: { 1: ['4♦'], 2: ['7♦'] },
    palpites: { 1: 1, 2: 1 },
    ordem_jogada: [1, 2],
    vitorias: { 1: 0, 2: 0 },
  });
  applyPlay(state, 1, 0);
  const r = applyPlay(state, 2, 0);
  assert.equal(r.ok && r.gameEnded, true);
  assert.equal(state.vidas[1], 0); // bet 1, won 0
  assert.deepEqual(state.eliminados, [1]);
  assert.equal(state.estado, 'terminado');
});

test('play validation: phase, turn, card index', () => {
  const state = baseState({ maos: { 1: ['5♣'], 2: ['6♣'], 3: ['7♣'] } });
  assert.equal(applyPlay(state, 2, 0).ok, false); // not their turn
  assert.equal(applyPlay(state, 1, -1).ok, false);
  assert.equal(applyPlay(state, 1, 1).ok, false); // out of range
  assert.equal(applyPlay(state, 1, 0.5).ok, false);
  assert.equal(state.mesa.length, 0); // nothing mutated on rejection
  state.estado = 'apostas';
  assert.equal(applyPlay(state, 1, 0).ok, false); // wrong phase
});

// --- Initial state ---------------------------------------------------------

test('createInitialGameState: startFrom max deals max cards, betting open', () => {
  const players = [1, 2, 3, 4].map((id) => ({ id, name: `P${id}` }));
  const state = createInitialGameState(players, 5, 'max', mulberry32(3), 123);
  assert.equal(state.cartas, 10);
  assert.equal(state.estado, 'apostas');
  assert.equal(state.direction, 'down');
  for (const pid of [1, 2, 3, 4]) {
    assert.equal(state.maos[pid].length, 10);
    assert.equal(state.vidas[pid], 5);
  }
  assert.equal(state.ordem_jogada[0], state.first_player);
  assert.equal(state.current_player_idx, 0);
});


test('last_trick snapshot: survives advance, clears on next first card', () => {
  const state = baseState({
    players: [1, 2],
    player_names: { 1: 'A', 2: 'B' },
    vidas: { 1: 3, 2: 3 },
    maos: { 1: ['Q♠', '4♦'], 2: ['5♣', '7♦'] },
    palpites: { 1: 1, 2: 1 },
    ordem_jogada: [2, 1],
    vitorias: { 1: 0, 2: 0 },
    dealer: 1,
    first_player: 2,
  });
  const t0 = 2_000_000;
  applyPlay(state, 2, 0, t0); // 5♣
  assert.equal(state.last_trick, undefined);
  const r = applyPlay(state, 1, 0, t0); // Q♠ wins the trick
  assert.equal(r.ok && r.winner, 1);
  assert.equal(state.estado, 'round_over');
  assert.deepEqual((state.last_trick as any)?.mesa, [[2, '5♣'], [1, 'Q♠']]);
  assert.equal((state.last_trick as any)?.winner, 1);
  assert.equal((state.last_trick as any)?.is_tie, false);
  assert.equal((state.last_trick as any)?.resolved_at, t0);
  // Dwell: no advance before 3.2s, advance at 3.2s, snapshot preserved
  // even though mesa is cleared (late client still sees the result).
  assert.equal(advanceRoundOver(state, t0 + 3000), false);
  assert.equal(advanceRoundOver(state, t0 + 3200), true);
  assert.deepEqual(state.mesa, []);
  assert.deepEqual((state.last_trick as any)?.mesa, [[2, '5♣'], [1, 'Q♠']]);
  // First card of the next trick clears the snapshot.
  applyPlay(state, 1, 0, t0 + 3300);
  assert.equal(state.last_trick, undefined);
});

test('last_trick snapshot: tie records null winner and next pot', () => {
  const state = baseState({
    players: [1, 2],
    player_names: { 1: 'A', 2: 'B' },
    vidas: { 1: 3, 2: 3 },
    maos: { 1: ['5♣', '4♦'], 2: ['5♥', '7♦'] },
    palpites: { 1: 0, 2: 0 },
    ordem_jogada: [1, 2],
    vitorias: { 1: 0, 2: 0 },
    dealer: 2,
    first_player: 1,
  });
  const t0 = 3_000_000;
  applyPlay(state, 1, 0, t0);
  applyPlay(state, 2, 0, t0);
  assert.equal((state.last_trick as any)?.is_tie, true);
  assert.equal((state.last_trick as any)?.winner, null);
  assert.equal((state.last_trick as any)?.multiplicador, 2);
  assert.equal((state.last_trick as any)?.cancelled_cards.length, 2);
});

test('final trick (1-card hand): J\u2666 vs J\u2665 suit tiebreak is not a tie', () => {
  const state = baseState({
    players: [1, 2],
    player_names: { 1: 'A', 2: 'B' },
    vidas: { 1: 3, 2: 3 },
    manilha: '7',
    maos: { 1: ['J\u2666'], 2: ['J\u2665'] },
    original_maos: { 1: ['J\u2666'], 2: ['J\u2665'] },
    palpites: { 1: 0, 2: 1 },
    ordem_jogada: [1, 2],
    vitorias: { 1: 0, 2: 0 },
    dealer: 2,
    first_player: 1,
    cartas: 1,
    current_round: 1,
  });
  applyPlay(state, 1, 0, 4_000_000);
  const r = applyPlay(state, 2, 0, 4_000_000);
  assert.equal(r.ok && r.winner, 2); // \u2665 beats \u2666 in suit order
  assert.equal(r.ok && r.isTie, false);
  assert.equal(r.ok && r.resolvedByTiebreaker, true);
  assert.equal(state.vitorias[2], 1);
  assert.equal(state.multiplicador, 1); // pot collected, nothing carries
  assert.equal(state.tie_in_previous_round, false);
  assert.equal(state.tie_resolved_by_tiebreaker, true);
  assert.deepEqual(state.cancelled_cards, []); // no grey/X display
  assert.equal((state.last_trick as any)?.is_tie, false);
  assert.equal((state.last_trick as any)?.winner, 2);
  assert.equal((state.last_trick as any)?.multiplicador, 1);
  assert.deepEqual((state.last_trick as any)?.cancelled_cards, []);
});

test('final trick: 4 players all cancel -> suit winner, not a tie, no grey cards', () => {
  const state = baseState({
    maos: { 1: ['3\u2666'], 2: ['3\u2663'], 3: ['7\u2665'], 4: ['7\u2660'] },
    players: [1, 2, 3, 4],
    player_names: { 1: 'A', 2: 'B', 3: 'C', 4: 'D' },
    vidas: { 1: 3, 2: 3, 3: 3, 4: 3 },
    palpites: { 1: 0, 2: 1, 3: 0, 4: 0 },
    ordem_jogada: [1, 2, 3, 4],
    vitorias: { 1: 0, 2: 0, 3: 0, 4: 0 },
    cartas: 1,
    current_round: 1,
    multiplicador: 2, // carried pot from a previous tied trick
  });
  for (const pid of [1, 2, 3, 4]) applyPlay(state, pid, 0, 5_000_000);
  // Highest strength is 3; among 3\u2666/3\u2663 suit order makes \u2663 (P2) win.
  assert.equal((state.last_trick as any)?.winner, 2);
  assert.equal((state.last_trick as any)?.is_tie, false);
  assert.equal((state.last_trick as any)?.tie_resolved_by_tiebreaker, true);
  assert.deepEqual((state.last_trick as any)?.cancelled_cards, []);
  assert.deepEqual(state.cancelled_cards, []);
  assert.equal(state.vitorias[2], 2); // collected the carried pot
  assert.equal(state.multiplicador, 1);
});

test('non-final tie still carries pot +1 with cancelled cards shown', () => {
  const r = resolveTrick([[1, 'J\u2666'], [2, 'J\u2665']], '7', false);
  assert.equal(r.isTie, true);
  assert.equal(r.winner, null);
  assert.equal(r.cancelled.length, 2);
});
