// Game component hooks (extracted Phase 3 from index.tsx, behavior
// unchanged): presence, error banner state, result-reveal timing, and
// status/waiting banner derivation.
import { useCallback, useEffect, useRef, useState } from 'react';
import type { GameState } from './types';

// Presence (Phase 3): seats with a live socket, null until first
// presence payload (unknown != everyone offline).
export function usePresence() {
  const [onlinePlayerIds, setOnlinePlayerIds] = useState<number[] | null>(null);
  const applyPresence = useCallback((data: any) => {
    const ids = data?.onlinePlayerIds ?? data?.lobby?.onlinePlayerIds;
    if (Array.isArray(ids)) setOnlinePlayerIds(ids);
  }, []);
  return { onlinePlayerIds, applyPresence };
}

export function useErrorMessage() {
  const [errorMessage, setErrorMessage] = useState<string>('');
  const [errorTimeout, setErrorTimeout] = useState<NodeJS.Timeout | null>(null);

  // Function to display errors in UI instead of browser alerts
  const showError = (message: string, duration: number = 5000) => {
    setErrorMessage(message);

    // Clear any existing timeout
    if (errorTimeout) {
      clearTimeout(errorTimeout);
    }

    // Set new timeout to clear error
    const timeout = setTimeout(() => {
      setErrorMessage('');
      setErrorTimeout(null);
    }, duration);

    setErrorTimeout(timeout);
  };

  // Clear error function
  const clearError = () => {
    setErrorMessage('');
    if (errorTimeout) {
      clearTimeout(errorTimeout);
      setErrorTimeout(null);
    }
  };

  return { errorMessage, showError, clearError };
}

// Result reveal: when a last_trick snapshot first appears, keep its
// cards + banner on screen for a minimum display time even if the
// server has already advanced to the next trick (mesa cleared).
export function useReveal(lastTrick: GameState['last_trick']) {
  const [revealVisible, setRevealVisible] = useState<boolean>(false);
  const revealKeyRef = useRef<string>('');
  const lastTrickKey = lastTrick
    ? `${lastTrick.hand}:${lastTrick.round}:${lastTrick.resolved_at}`
    : '';
  useEffect(() => {
    if (!lastTrickKey || revealKeyRef.current === lastTrickKey) return;
    revealKeyRef.current = lastTrickKey;
    setRevealVisible(true);
    const timer = setTimeout(() => setRevealVisible(false), 3200);
    return () => clearTimeout(timer);
  }, [lastTrickKey]);

  const resetReveal = useCallback(() => {
    revealKeyRef.current = '';
    setRevealVisible(false);
  }, []);

  return { revealVisible, resetReveal };
}

export type NotificationType = 'turn' | 'waiting' | 'gameState' | 'nextHand' | '';

// Status + waiting banner derivation from game state.
export function useGameStatus(
  playerId: number,
  t: (key: string, params?: Record<string, string | number>) => string
) {
  const [gameStatusKey, setGameStatusKey] = useState<string>('');
  const [gameStatusParams, setGameStatusParams] = useState<Record<string, string | number>>({});
  const [waitingMsgKey, setWaitingMsgKey] = useState<string>('');
  const [waitingMsgParams, setWaitingMsgParams] = useState<Record<string, string | number>>({});
  const [notificationType, setNotificationType] = useState<NotificationType>('');
  const [tieNotificationTimeout, setTieNotificationTimeout] = useState<NodeJS.Timeout | null>(null);

  // Handle tie notification with appropriate delay and cleanup
  const handleTieNotification = (multiplicador: number, isHost: boolean) => {
    // Clear any existing timeout
    if (tieNotificationTimeout) {
      clearTimeout(tieNotificationTimeout);
    }

    // Set immediate notification
    setNotificationType('gameState');

    // Set timeout for clearing the notification
    const timeout = setTimeout(() => {
      setNotificationType('');
      setTieNotificationTimeout(null);
    }, 5000);

    setTieNotificationTimeout(timeout);
  };

  // Update game status and waiting messages
  const updateGameStatus = (state: GameState) => {
    if (!state) return;

    // Clear previous messages
    setGameStatusKey('');
    setGameStatusParams({});
    setWaitingMsgKey('');
    setWaitingMsgParams({});
    setNotificationType('');

    const isMyTurn = state.ordem_jogada?.[state.current_player_idx || 0] === playerId;
    const currentPlayerName = state.player_names[state.ordem_jogada?.[state.current_player_idx || 0] || 0] || '';

    // Determine message based on game state
    switch (state.estado) {
      case 'aguardando':
        if (playerId === 1) {
          setGameStatusKey('waiting_to_start');
          setNotificationType('nextHand'); // host controls it: not a red wait
        } else {
          setWaitingMsgKey('waiting_for_host');
          setNotificationType('waiting');
        }
        break;

      case 'apostas':
        if (isMyTurn) {
          setGameStatusKey('your_turn_bet');
          setNotificationType('turn');
        } else {
          setWaitingMsgKey('waiting_for_bet');
          setWaitingMsgParams({ player: currentPlayerName });
          setNotificationType('waiting');
        }
        break;

      case 'jogando':
        if (isMyTurn) {
          setGameStatusKey('your_turn_play');
          setNotificationType('turn');
        } else {
          setWaitingMsgKey('waiting_for_play');
          setWaitingMsgParams({ player: currentPlayerName });
          setNotificationType('waiting');
        }
        break;

      case 'round_over': {
        // Check if this was a tie round first
        // A final trick can never tie (suit tiebreaker resolves it), so
        // trust the snapshot flag only — never infer from cancelled cards.
        const isTieRound = state.last_trick?.is_tie ?? state.tie_in_previous_round;
        if (isTieRound) {
          // multiplicador is the next trick's pot (+1 per tied trick).
          const multiplier = state.multiplicador && state.multiplicador > 1 ? state.multiplicador : 2;
          setGameStatusKey('round_tied_next_worth_more');
          setGameStatusParams({ multiplier });
        } else if (state.last_round_winner && state.player_names) {
          // Show who won the round and that next round is starting
          const winnerName = state.player_names[state.last_round_winner] || t('player_default', { id: state.last_round_winner });
          setGameStatusKey('round_winner_next_round');
          setGameStatusParams({ name: winnerName });
        } else {
          setGameStatusKey('round_completed_next_round');
        }
        setNotificationType('nextHand');

        // Next trick arrives via the server round-advance timer push.
        break;
      }

      case 'hand_over':
        setGameStatusKey('hand_completed');
        setNotificationType('nextHand');
        break;

      case 'terminado':
        setGameStatusKey('game_finished');
        setNotificationType('gameState');
        break;

      default:
        console.warn('Unknown game state:', state.estado, 'Full state:', state);
        setGameStatusKey('unknown_state');
        setNotificationType('gameState');
    }
  };

  return {
    gameStatusKey,
    gameStatusParams,
    waitingMsgKey,
    waitingMsgParams,
    notificationType,
    updateGameStatus,
    handleTieNotification,
  };
}
