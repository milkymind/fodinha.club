// Shared Game component types (extracted Phase 3, verbatim).

export interface GameProps {
  gameId: string;
  playerId: number;
  onLeaveGame: () => void;
  onReturnToLobby?: () => void;
}

export interface GameState {
  players: number[];
  player_names: { [key: number]: string };
  vidas: { [key: number]: number };
  estado: string;
  carta_meio?: string;
  manilha?: string;
  maos?: { [key: number]: string[] };
  hand_counts?: { [key: number]: number };
  palpites?: { [key: number]: number };
  initial_lives: number;
  current_round?: number;
  current_hand?: number;
  current_player_idx?: number;
  ordem_jogada?: number[];
  multiplicador?: number;
  soma_palpites?: number;
  mesa?: [number, string][];
  vitorias?: { [key: number]: number };
  dealer?: number;
  first_player?: number;
  cartas?: number;
  eliminados?: number[];
  last_round_winner?: number;
  last_trick_winner?: number;
  round_over_timestamp?: number;
  tie_in_previous_round?: boolean;
  inactive_players?: number[];
  tie_resolved_by_tiebreaker?: boolean;
  winning_card_played_by?: number;
  cancelled_cards?: [number, string][];
  // Snapshot of the last resolved trick (server-preserved across the
  // round advance) so the result reveal survives delivery lag.
  last_trick?: {
    mesa: [number, string][];
    winner: number | null;
    leader: number;
    is_tie: boolean;
    tie_resolved_by_tiebreaker: boolean;
    winning_card?: string;
    cancelled_cards: [number, string][];
    multiplicador: number;
    round: number;
    hand: number;
    resolved_at: number;
  };
  middle_card_workaround?: { used: boolean; card?: string };
  host_id?: number;
}

