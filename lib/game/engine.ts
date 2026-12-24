// Pure Fodinha game engine: deck, dealing, betting, trick resolution,
// scoring and hand progression. No I/O, no transport, no storage — API
// routes own auth (seat tokens), persistence (in-process lobby store), projection and
// DB tracking, and call into here for every rules transition.
//
// State shape is the existing wire/storage shape (Portuguese field names)
// so extraction required no client or stored-state changes. Transitions
// mutate the state object they are given (routes own that object) and
// return an info record describing what happened, for tracking/logging.
//
// House rules encoded here (Matheus, confirmed 2026-12-23):
//  - Tie multiplier is +1 pot-style: each tied trick adds 1 to the pot,
//    the next winner collects the whole pot. NOT ×2 compounding.
//  - Final trick uses the same sequential pair-cancellation as any other
//    trick: first two of a kind cancel, a third stays live and can win.
//    Only when every card cancels does the suit tiebreaker apply, among
//    the highest-strength cancelled cards (strength first, then suit).

export type PlayerId = number;
export type MesaEntry = [PlayerId, string];

// Minimum time a resolved trick stays on the table before the next trick
// starts. Playtest (2026-12-23): at 1.5s, delivery lag meant the losing
// player sometimes never saw the winning card before the mesa cleared.
export const ROUND_OVER_DWELL_MS = 3200;

// Snapshot of the most recently resolved trick. Survives the round
// advance (which clears `mesa`) so a client that receives state late —
// or reconnects during the reveal — can still render the final cards
// and result banner. Cleared when the next trick's first card is played
// or a new hand is dealt.
export interface LastTrick {
  mesa: MesaEntry[];
  winner: PlayerId | null; // null on a tie (pot carries over)
  leader: PlayerId; // who leads next (winner, or last to play on a tie)
  is_tie: boolean;
  tie_resolved_by_tiebreaker: boolean;
  winning_card?: string;
  cancelled_cards: MesaEntry[];
  multiplicador: number; // pot collected by winner, or next trick's pot on a tie
  round: number;
  hand: number;
  resolved_at: number;
}

export interface GameState {
  players: PlayerId[];
  player_names: { [key: number]: string };
  vidas: { [key: number]: number };
  estado: string;
  carta_meio?: string;
  manilha?: string;
  maos: { [key: number]: string[] };
  original_maos?: { [key: number]: string[] };
  palpites: { [key: number]: number };
  initial_lives: number;
  current_round?: number;
  current_hand?: number;
  current_player_idx: number;
  ordem_jogada: PlayerId[];
  multiplicador: number;
  soma_palpites?: number;
  mesa: MesaEntry[];
  vitorias: { [key: number]: number };
  dealer?: PlayerId;
  first_player?: PlayerId;
  cartas?: number;
  eliminados: PlayerId[];
  last_round_winner?: PlayerId;
  last_trick_winner?: PlayerId;
  direction?: 'up' | 'down';
  startFrom?: 'one' | 'max';
  maxCardsPerPlayer?: number;
  round_over_timestamp?: number;
  cards_played_this_round?: number;
  tie_in_previous_round?: boolean;
  tie_resolved_by_tiebreaker?: boolean;
  winning_card_played_by?: PlayerId;
  cancelled_cards?: MesaEntry[];
  last_trick?: LastTrick;
  middle_card_workaround?: { used: boolean; card?: string };
  last_activity?: { [key: number]: number };
  [key: string]: any;
}

export type Rng = () => number;

// ---------------------------------------------------------------------------
// Cards
// ---------------------------------------------------------------------------

export const SUITS = ['♣', '♥', '♠', '♦'];
export const VALUES = ['4', '5', '6', '7', 'Q', 'J', 'K', 'A', '2', '3'];

const ORDEM_CARTAS: { [value: string]: number } = {
  '4': 0, '5': 1, '6': 2, '7': 3, 'Q': 4, 'J': 5, 'K': 6, 'A': 7, '2': 8, '3': 9,
};
// Manilha suit ranking: ♣ > ♥ > ♠ > ♦.
const ORDEM_NAIPE_MANILHA: { [suit: string]: number } = { '♦': 0, '♠': 1, '♥': 2, '♣': 3 };
// Final-trick all-cancelled tiebreaker uses the same suit order.
const ORDEM_NAIPE_DESEMPATE: { [suit: string]: number } = { '♣': 3, '♥': 2, '♠': 1, '♦': 0 };

export function getCardValue(card: string): string {
  return card.substring(0, card.length - 1);
}

export function getCardSuit(card: string): string {
  return card.charAt(card.length - 1);
}

// Manilhas (value === manilha) beat everything and are ranked among
// themselves by suit, so two manilhas never have equal strength and
// never cancel each other.
export function getCardStrength(card: string, manilha?: string): number {
  const value = getCardValue(card);
  if (manilha && value === manilha) {
    return 100 + (ORDEM_NAIPE_MANILHA[getCardSuit(card)] || 0);
  }
  return ORDEM_CARTAS[value] || 0;
}

// The manilha is the value after the flipped middle card (wrapping 3 -> 4).
export function manilhaFor(cartaMeio: string): string {
  const valueIndex = VALUES.indexOf(getCardValue(cartaMeio));
  return VALUES[(valueIndex + 1) % VALUES.length];
}

export function buildDeck(): string[] {
  return SUITS.flatMap((suit) => VALUES.map((value) => value + suit));
}

export function shuffle<T>(array: T[], rng: Rng = Math.random): T[] {
  const result = [...array];
  for (let i = result.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
}

// ---------------------------------------------------------------------------
// Dealing / hand size
// ---------------------------------------------------------------------------

export interface DealtHand {
  cartaMeio: string;
  manilha: string;
  hands: { [key: number]: string[] };
  middleCardWorkaround: { used: boolean; card?: string };
}

// Deal `cartas` cards to each player and flip the middle card that sets
// the manilha. When players × cartas === 40 the whole deck is needed, so
// the flipped card is shown to everyone and then dealt into a random
// player's hand as their final card. Dealing cartas-1 first and then one
// more each (the recipient's last card being the flipped one) keeps every
// hand at exactly `cartas`.
export function dealHand(playerIds: PlayerId[], cartas: number, rng: Rng = Math.random): DealtHand {
  const deck = shuffle(buildDeck(), rng);
  const cartaMeio = deck.shift() as string;
  const manilha = manilhaFor(cartaMeio);
  const needsWorkaround = playerIds.length * cartas === 40;
  const recipient = needsWorkaround
    ? playerIds[Math.floor(rng() * playerIds.length)]
    : undefined;

  const hands: { [key: number]: string[] } = {};
  const firstPass = needsWorkaround ? cartas - 1 : cartas;
  for (const pid of playerIds) {
    hands[pid] = deck.splice(0, firstPass);
  }
  if (needsWorkaround) {
    for (const pid of playerIds) {
      hands[pid].push(pid === recipient ? cartaMeio : (deck.shift() as string));
    }
  }

  return {
    cartaMeio,
    manilha,
    hands,
    middleCardWorkaround: needsWorkaround
      ? { used: true, card: cartaMeio }
      : { used: false },
  };
}

// Largest hand size for N players: floor(40/N), using the middle-card
// workaround at the maximum (e.g. 4 players -> 10, 10 players -> 4).
export function maxCardsPerPlayer(numPlayers: number): number {
  return Math.floor(40 / numPlayers);
}

// Wave progression: 1 -> max -> 1 -> ... (or starting at max going down).
// `cartas === undefined` means the first hand has not been sized yet.
export function nextHandSize(
  cartas: number | undefined,
  direction: 'up' | 'down',
  startFrom: 'one' | 'max' | undefined,
  maxCards: number
): { cartas: number; direction: 'up' | 'down' } {
  if (cartas === undefined) {
    return { cartas: startFrom === 'max' ? maxCards : 1, direction };
  }
  if (direction === 'up') {
    const next = cartas + 1;
    if (next >= maxCards) return { cartas: maxCards, direction: 'down' };
    return { cartas: next, direction };
  }
  const next = cartas - 1;
  if (next <= 1) return { cartas: 1, direction: 'up' };
  return { cartas: next, direction };
}

// Play order starting at `first`, wrapping around, active players only.
export function playOrderFrom(
  players: PlayerId[],
  first: PlayerId,
  eliminados: PlayerId[] = []
): PlayerId[] {
  const startIdx = players.indexOf(first);
  const rotated =
    startIdx === -1
      ? [...players]
      : [...players.slice(startIdx), ...players.slice(0, startIdx)];
  return rotated.filter((pid) => !eliminados.includes(pid));
}

export function activePlayers(state: GameState): PlayerId[] {
  return state.players.filter((pid) => !state.eliminados.includes(pid));
}

// ---------------------------------------------------------------------------
// Game / hand setup
// ---------------------------------------------------------------------------

export interface LobbyPlayerRef {
  id: PlayerId;
  name: string;
}

// Initial state for a freshly started game (first hand dealt, betting open).
export function createInitialGameState(
  lobbyPlayers: LobbyPlayerRef[],
  lives: number,
  startFrom: 'one' | 'max',
  rng: Rng = Math.random,
  now: number = Date.now()
): GameState {
  const players = lobbyPlayers.map((p) => p.id);
  const maxCards = maxCardsPerPlayer(players.length);
  const cartas = startFrom === 'max' ? maxCards : 1;
  const dealt = dealHand(players, cartas, rng);
  const dealer = players[Math.floor(rng() * players.length)];
  const firstPlayer = players[(players.indexOf(dealer) + 1) % players.length];

  return {
    players,
    player_names: Object.fromEntries(lobbyPlayers.map((p) => [p.id, p.name])),
    vidas: Object.fromEntries(players.map((pid) => [pid, lives])),
    estado: 'apostas',
    carta_meio: dealt.cartaMeio,
    manilha: dealt.manilha,
    maos: dealt.hands,
    original_maos: JSON.parse(JSON.stringify(dealt.hands)),
    palpites: {},
    initial_lives: lives,
    current_round: 1,
    current_hand: 0,
    current_player_idx: 0,
    ordem_jogada: playOrderFrom(players, firstPlayer),
    multiplicador: 1,
    soma_palpites: 0,
    mesa: [],
    vitorias: Object.fromEntries(players.map((pid) => [pid, 0])),
    dealer,
    first_player: firstPlayer,
    cartas,
    eliminados: [],
    direction: startFrom === 'max' ? 'down' : 'up',
    startFrom,
    maxCardsPerPlayer: maxCards,
    tie_in_previous_round: false,
    tie_resolved_by_tiebreaker: false,
    winning_card_played_by: undefined,
    cancelled_cards: [],
    last_activity: Object.fromEntries(players.map((pid) => [pid, now])),
    middle_card_workaround: dealt.middleCardWorkaround,
  };
}

// Skeleton used when start-round is called before any game state exists.
export function createAwaitingState(
  lobbyPlayers: LobbyPlayerRef[],
  lives: number
): GameState {
  const players = lobbyPlayers.map((p) => p.id);
  return {
    players,
    player_names: Object.fromEntries(lobbyPlayers.map((p) => [p.id, p.name])),
    vidas: Object.fromEntries(players.map((pid) => [pid, lives])),
    estado: 'aguardando',
    initial_lives: lives,
    current_round: 0,
    current_hand: 0,
    current_player_idx: 0,
    ordem_jogada: [],
    multiplicador: 1,
    mesa: [],
    maos: {},
    palpites: {},
    vitorias: {},
    eliminados: [],
    direction: 'up',
  };
}

export interface StartHandResult {
  cartas: number;
  dealer: PlayerId;
  firstPlayer: PlayerId;
  cartaMeio: string;
  manilha: string;
  maxCards: number;
}

// Deal the next hand from 'aguardando': rotate dealer, advance the wave,
// deal to active players, open betting. Caller checks estado first.
export function startNextHand(state: GameState, rng: Rng = Math.random): StartHandResult {
  if (state.dealer === undefined) {
    state.dealer = state.players[Math.floor(rng() * state.players.length)];
  } else {
    const idx = state.players.indexOf(state.dealer);
    state.dealer = state.players[(idx + 1) % state.players.length];
  }
  const dealerIdx = state.players.indexOf(state.dealer);
  state.first_player = state.players[(dealerIdx + 1) % state.players.length];

  state.multiplicador = 1;
  state.palpites = {};
  state.vitorias = {};
  state.mesa = [];
  state.eliminados = state.eliminados || [];
  state.tie_in_previous_round = false;
  state.tie_resolved_by_tiebreaker = false;
  state.winning_card_played_by = undefined;
  state.cancelled_cards = [];
  state.last_trick = undefined;
  state.current_hand = (state.current_hand || 0) + 1;
  state.current_round = 1;

  const active = activePlayers(state);
  const maxCards = maxCardsPerPlayer(active.length);
  if (!state.direction) {
    state.direction = state.startFrom === 'max' ? 'down' : 'up';
  }
  const sized = nextHandSize(state.cartas, state.direction, state.startFrom, maxCards);
  state.cartas = sized.cartas;
  state.direction = sized.direction;

  const dealt = dealHand(active, state.cartas, rng);
  state.carta_meio = dealt.cartaMeio;
  state.manilha = dealt.manilha;
  state.maos = dealt.hands;
  state.middle_card_workaround = dealt.middleCardWorkaround;
  if (state.cartas === 1) {
    state.original_maos = JSON.parse(JSON.stringify(state.maos));
  } else {
    delete state.original_maos;
  }

  state.estado = 'apostas';
  state.ordem_jogada = playOrderFrom(state.players, state.first_player, state.eliminados);
  state.current_player_idx = 0;
  state.soma_palpites = 0;
  for (const pid of state.players) {
    if (state.eliminados.includes(pid)) state.maos[pid] = [];
    state.vitorias[pid] = 0;
  }

  return {
    cartas: state.cartas,
    dealer: state.dealer,
    firstPlayer: state.first_player,
    cartaMeio: state.carta_meio,
    manilha: state.manilha,
    maxCards,
  };
}

// ---------------------------------------------------------------------------
// Betting
// ---------------------------------------------------------------------------

export type EngineError = { ok: false; error: string };
export type EngineOk<T> = { ok: true } & T;

export function validateBet(
  state: GameState,
  playerId: PlayerId,
  bet: number
): EngineError | { ok: true } {
  if (state.estado !== 'apostas') {
    return { ok: false, error: 'Not in betting phase' };
  }
  if (state.ordem_jogada[state.current_player_idx] !== playerId) {
    return { ok: false, error: 'Not your turn to bet' };
  }
  if (!Number.isInteger(bet) || bet < 0 || bet > (state.cartas || 0)) {
    return { ok: false, error: `Bet must be between 0 and ${state.cartas}` };
  }
  // Last bettor may not make total bets equal the number of cards, so
  // at least one player must miss their bet.
  if (state.current_player_idx === state.ordem_jogada.length - 1) {
    const currentTotal = Object.values(state.palpites).reduce((a, b) => a + b, 0);
    if (currentTotal + bet === state.cartas) {
      return {
        ok: false,
        error: 'Last player cannot make the total bets equal to the number of cards.',
      };
    }
  }
  return { ok: true };
}

export interface ApplyBetResult {
  somaPalpites: number;
  allBet: boolean;
  isLastToBet: boolean;
  livesBeforeBet: number;
}

// Record a (validated) bet; opens the playing phase once everyone has bet.
export function applyBet(state: GameState, playerId: PlayerId, bet: number): ApplyBetResult {
  const isLastToBet = state.current_player_idx === state.ordem_jogada.length - 1;
  const livesBeforeBet = state.vidas[playerId] || 0;

  state.palpites[playerId] = bet;
  state.soma_palpites = Object.values(state.palpites).reduce((a, b) => a + b, 0);
  state.current_player_idx =
    (state.current_player_idx + 1) % state.ordem_jogada.length;

  const allBet = Object.keys(state.palpites).length === state.ordem_jogada.length;
  if (allBet) {
    state.estado = 'jogando';
    state.current_player_idx = 0;
  }
  return { somaPalpites: state.soma_palpites, allBet, isLastToBet, livesBeforeBet };
}

// ---------------------------------------------------------------------------
// Trick resolution
// ---------------------------------------------------------------------------

export interface TrickResolution {
  // Winner, or null on a (non-final) tie. On a tie the caller leads the
  // next trick with the last player to play.
  winner: PlayerId | null;
  winningCard?: string;
  isTie: boolean;
  // Final trick, everything cancelled, winner picked by suit tiebreaker.
  resolvedByTiebreaker: boolean;
  remaining: MesaEntry[];
  cancelled: MesaEntry[];
}

// Sequential pair-cancellation in play order: a card cancels with the
// earliest still-live card of equal strength; both die. A third of a kind
// therefore stays live (first two cancelled each other). This applies to
// the final trick too (Matheus's ruling) — no special final-trick
// cancellation. If cards remain, the highest strength wins (unique after
// cancellation; manilhas differ by suit). If everything cancels:
//  - non-final trick: tie, pot (multiplicador) grows by 1;
//  - final trick: suit tiebreaker among the highest-strength cancelled
//    cards (strength first, then ♣ > ♥ > ♠ > ♦).
export function resolveTrick(
  mesa: MesaEntry[],
  manilha: string | undefined,
  isFinalTrick: boolean
): TrickResolution {
  const remaining: MesaEntry[] = [];
  const cancelled: MesaEntry[] = [];

  for (const entry of mesa) {
    const strength = getCardStrength(entry[1], manilha);
    const matchIdx = remaining.findIndex(
      ([, card]) => getCardStrength(card, manilha) === strength
    );
    if (matchIdx === -1) {
      remaining.push(entry);
    } else {
      cancelled.push(remaining[matchIdx], entry);
      remaining.splice(matchIdx, 1);
    }
  }

  if (remaining.length > 0) {
    let best = remaining[0];
    for (const entry of remaining) {
      if (getCardStrength(entry[1], manilha) > getCardStrength(best[1], manilha)) {
        best = entry;
      }
    }
    return {
      winner: best[0],
      winningCard: best[1],
      isTie: false,
      resolvedByTiebreaker: false,
      remaining,
      cancelled,
    };
  }

  if (!isFinalTrick) {
    return {
      winner: null,
      isTie: true,
      resolvedByTiebreaker: false,
      remaining,
      cancelled,
    };
  }

  // Final trick, all cancelled: highest strength first, then suit.
  let best = cancelled[0];
  for (const entry of cancelled) {
    const strength = getCardStrength(entry[1], manilha);
    const bestStrength = getCardStrength(best[1], manilha);
    if (
      strength > bestStrength ||
      (strength === bestStrength &&
        (ORDEM_NAIPE_DESEMPATE[getCardSuit(entry[1])] || 0) >
          (ORDEM_NAIPE_DESEMPATE[getCardSuit(best[1])] || 0))
    ) {
      best = entry;
    }
  }
  return {
    winner: best ? best[0] : null,
    winningCard: best ? best[1] : undefined,
    isTie: false,
    resolvedByTiebreaker: true,
    remaining,
    cancelled,
  };
}

// ---------------------------------------------------------------------------
// Playing a card
// ---------------------------------------------------------------------------

// Advance 'round_over' -> 'jogando' once the result-reveal dwell
// (ROUND_OVER_DWELL_MS) has
// elapsed. Winner of the previous trick leads (on a tie, last_round_winner
// holds the last player to play, who leads). Returns true if it advanced.
export function advanceRoundOver(state: GameState, now: number = Date.now()): boolean {
  if (
    state.estado !== 'round_over' ||
    !state.current_round ||
    !state.cartas ||
    state.current_round >= state.cartas ||
    !state.round_over_timestamp ||
    now - state.round_over_timestamp < ROUND_OVER_DWELL_MS
  ) {
    return false;
  }

  const active = activePlayers(state);
  let leader: PlayerId;
  if (state.last_round_winner && active.includes(state.last_round_winner)) {
    leader = state.last_round_winner;
  } else if (state.first_player && active.includes(state.first_player)) {
    leader = state.first_player;
  } else {
    // first_player missing/eliminated: next active player after the dealer.
    leader = active[0];
    if (state.dealer !== undefined) {
      const dealerIdx = state.players.indexOf(state.dealer);
      for (let i = 1; i <= state.players.length; i++) {
        const candidate = state.players[(dealerIdx + i) % state.players.length];
        if (!state.eliminados.includes(candidate)) {
          leader = candidate;
          break;
        }
      }
    }
  }

  state.estado = 'jogando';
  state.current_round++;
  state.mesa = [];
  state.cards_played_this_round = 0;
  state.cancelled_cards = [];
  state.winning_card_played_by = undefined;
  state.ordem_jogada = playOrderFrom(state.players, leader, state.eliminados);
  state.current_player_idx = 0;
  state.round_over_timestamp = undefined;
  return true;
}

export interface ScoreHandResult {
  eliminados: PlayerId[];
  gameEnded: boolean;
}

// End-of-hand scoring: lose |bet - tricks won| lives; eliminated at <= 0.
// PR #15 rule: the game ends as soon as any player is eliminated.
export function scoreHand(state: GameState): ScoreHandResult {
  for (const pid of state.players) {
    if (state.eliminados.includes(pid)) continue;
    const diff = Math.abs((state.palpites[pid] || 0) - (state.vitorias[pid] || 0));
    state.vidas[pid] -= diff;
  }
  state.eliminados = state.players.filter((pid) => state.vidas[pid] <= 0);
  return { eliminados: state.eliminados, gameEnded: state.eliminados.length >= 1 };
}

export interface ApplyPlayResult {
  card: string;
  mesaLengthBefore: number;
  trickResolved: boolean;
  winner: PlayerId | null;
  winningCard?: string;
  isTie: boolean;
  resolvedByTiebreaker: boolean;
  handComplete: boolean;
  gameEnded: boolean;
}

// Play a card by hand index. Validates phase/turn/index; on the last card
// of a trick resolves it (multiplier pot, scoring, elimination, estado
// transitions). Caller runs advanceRoundOver first if applicable.
export function applyPlay(
  state: GameState,
  playerId: PlayerId,
  cardIndex: number,
  now: number = Date.now()
): EngineError | EngineOk<ApplyPlayResult> {
  if (state.estado !== 'jogando') {
    return { ok: false, error: 'Not in playing phase' };
  }
  if (state.ordem_jogada[state.current_player_idx] !== playerId) {
    return { ok: false, error: 'Not your turn to play' };
  }
  if (state.cards_played_this_round === undefined) {
    state.cards_played_this_round = state.mesa.length;
  }

  // One-card (forehead) hands play from the preserved original hand.
  const usingOriginal = state.cartas === 1 && !!state.original_maos;
  const hand = usingOriginal ? state.original_maos![playerId] : state.maos[playerId];
  if (!hand || !Number.isInteger(cardIndex) || cardIndex < 0 || cardIndex >= hand.length) {
    return { ok: false, error: 'Invalid card index' };
  }
  const mesaLengthBefore = state.mesa.length;
  if (mesaLengthBefore === 0) state.last_trick = undefined;
  const card = hand.splice(cardIndex, 1)[0];
  if (usingOriginal && state.maos[playerId] && state.maos[playerId].length > 0) {
    state.maos[playerId].splice(cardIndex, 1);
  }
  state.mesa.push([playerId, card]);
  state.cards_played_this_round = (state.cards_played_this_round || 0) + 1;
  state.current_player_idx =
    (state.current_player_idx + 1) % state.ordem_jogada.length;

  const result: ApplyPlayResult = {
    card,
    mesaLengthBefore,
    trickResolved: false,
    winner: null,
    isTie: false,
    resolvedByTiebreaker: false,
    handComplete: false,
    gameEnded: false,
  };

  const activeCount = activePlayers(state).length;
  if (state.mesa.length !== activeCount) {
    return { ok: true, ...result };
  }

  // Everyone has played: resolve the trick.
  result.trickResolved = true;
  const isFinalTrick = state.current_round === state.cartas;
  const resolution = resolveTrick(state.mesa, state.manilha, isFinalTrick);
  // A final trick resolved by suit tiebreaker is NOT a tie and its cards
  // did not "cancel" for display purposes: the winning card must render
  // highlighted and the loser normal, never both greyed with an X.
  // (resolution.cancelled still records the pair-cancellation internally.)
  const displayCancelled = resolution.resolvedByTiebreaker ? [] : resolution.cancelled;
  state.cancelled_cards = displayCancelled;
  result.isTie = resolution.isTie;
  result.resolvedByTiebreaker = resolution.resolvedByTiebreaker;
  result.winningCard = resolution.winningCard;

  const lastPlayer = state.mesa[state.mesa.length - 1][0];
  const leader = resolution.winner ?? lastPlayer;
  result.winner = leader;

  if (resolution.isTie) {
    // Pot grows by 1 (+1 house rule); last player to play leads next.
    state.multiplicador = (state.multiplicador || 1) + 1;
    state.tie_in_previous_round = true;
    state.tie_resolved_by_tiebreaker = false;
    state.winning_card_played_by = undefined;
  } else {
    state.vitorias[leader] = (state.vitorias[leader] || 0) + (state.multiplicador || 1);
    state.multiplicador = 1;
    state.tie_in_previous_round = false;
    state.tie_resolved_by_tiebreaker = resolution.resolvedByTiebreaker;
    state.winning_card_played_by = leader;
  }
  state.last_round_winner = leader;
  state.last_trick_winner = leader;
  state.last_trick = {
    mesa: [...state.mesa],
    winner: resolution.winner,
    leader,
    is_tie: resolution.isTie,
    tie_resolved_by_tiebreaker: resolution.resolvedByTiebreaker,
    winning_card: resolution.winningCard,
    cancelled_cards: [...displayCancelled],
    multiplicador: state.multiplicador || 1,
    round: state.current_round || 1,
    hand: state.current_hand || 0,
    resolved_at: now,
  };

  const isRoundComplete = state.cards_played_this_round === activeCount;
  if (!isRoundComplete) {
    // Counter drift fallback (pre-existing behavior): winner leads, clear.
    const winnerIdx = state.ordem_jogada.indexOf(leader);
    state.current_player_idx = winnerIdx === -1 ? 0 : winnerIdx;
    state.mesa = [];
    return { ok: true, ...result };
  }

  state.cards_played_this_round = 0;
  if ((state.current_round || 1) < (state.cartas || 1)) {
    // More tricks in this hand: pause in round_over (mesa stays visible).
    state.estado = 'round_over';
    state.round_over_timestamp = now;
    return { ok: true, ...result };
  }

  // Hand complete: score lives, check elimination / game end.
  result.handComplete = true;
  state.estado = 'round_over';
  state.round_over_timestamp = now;
  state.winning_card_played_by = leader;
  const scored = scoreHand(state);
  result.gameEnded = scored.gameEnded;
  state.estado = scored.gameEnded ? 'terminado' : 'aguardando';
  return { ok: true, ...result };
}
