import { useState, useEffect, useContext, useCallback, useRef } from 'react';
import { SocketContext } from '../../../contexts/SocketContext';
import { useLanguage } from '../../../contexts/LanguageContext';
import styles from '../../../styles/Game.module.css';
import homeStyles from '../../../styles/Home.module.css';
import HeaderLogo from '../../../components/HeaderLogo';
import { 
  getCardColorClass, 
  getSuitClass, 
  formatCard, 
  getCardValue, 
  getCardStrength,
  sortCardsByStrength 
} from './utils/cardLogic';
import { PlayerHand } from './PlayerHand';
import { BettingPanel } from './BettingPanel';
import { GameBoard } from './GameBoard';
import { PlayerList } from './PlayerList';
import { seatHeaders, seatTokenFor, pendingIdempotencyKey, clearPendingIdempotencyKey } from '../../../lib/seat-client';
import type { GameProps, GameState } from './types';
import { usePresence, useErrorMessage, useReveal, useGameStatus } from './hooks';
import { LoadingGame, GameHeader, ErrorBanner, NotificationArea, GameOverPanel } from './GamePanels';

export default function Game({ gameId, playerId, onLeaveGame, onReturnToLobby }: GameProps) {
  const socket = useContext(SocketContext);
  const { t, language } = useLanguage();
  
  // Debug: Check if t function is working (removed to reduce console spam)
  // console.log('Translation test:', t('your_turn_bet'));
  
  const [gameState, setGameState] = useState<GameState | null>(null);
  const {
    gameStatusKey, gameStatusParams, waitingMsgKey, waitingMsgParams,
    notificationType, updateGameStatus, handleTieNotification,
  } = useGameStatus(playerId, t);
  const [lastPlayedCard, setLastPlayedCard] = useState<{playerId: number, card: string} | null>(null);
  const [prevRoundWinner, setPrevRoundWinner] = useState<number | null>(null);
  const [roundEndMessage, setRoundEndMessage] = useState<string | null>(null);
  const [prevRound, setPrevRound] = useState<number | null>(null);
  const [prevHand, setPrevHand] = useState<number | null>(null);
  const [lastSocketActivity, setLastSocketActivity] = useState<number>(Date.now());
  const [roundTransitionActive, setRoundTransitionActive] = useState<boolean>(false);
  const [lastPollingTime, setLastPollingTime] = useState<number>(Date.now());
  const [isProcessingGameState, setIsProcessingGameState] = useState<boolean>(false);
  const [isSubmittingBet, setIsSubmittingBet] = useState<boolean>(false);
  const [isPlayingCard, setIsPlayingCard] = useState<boolean>(false);
  const [clickedCardIndex, setClickedCardIndex] = useState<number | null>(null);
  const [lastActionTime, setLastActionTime] = useState<number>(0);
  const [pendingActions, setPendingActions] = useState<Set<string>>(new Set());
  const [socketReady, setSocketReady] = useState<boolean>(false);
  const [lastRequestTimestamps, setLastRequestTimestamps] = useState<Record<string, number>>({});
  const [reconnectAttempts, setReconnectAttempts] = useState<number>(0);
  const actionDebounceTimers = useRef<Record<string, NodeJS.Timeout>>({});
  const [stateVersion, setStateVersion] = useState<number>(0);
  const { onlinePlayerIds, applyPresence } = usePresence();
  const lastVersionRef = useRef<{ gameId: string; version: number }>({ gameId: '', version: 0 });
  const gameStateRef = useRef<GameState | null>(null);
  const etagRef = useRef<string | null>(null);
  const syncInProgressRef = useRef<boolean>(false);
  const applyGameState = (state: any, version?: number): boolean => {
    if (!state) return false;
    if (typeof version === 'number') {
      if (lastVersionRef.current.gameId !== gameId) {
        lastVersionRef.current = { gameId, version: 0 };
      }
      if (version < lastVersionRef.current.version) return false;
      lastVersionRef.current = { gameId, version };
      setStateVersion(version);
    }
    gameStateRef.current = state;
    setGameState(state);
    return true;
  };
  useEffect(() => {
    lastVersionRef.current = { gameId, version: 0 };
    gameStateRef.current = null;
    etagRef.current = null;
    resetReveal();
  }, [gameId]);

  const lastTrick = gameState?.last_trick;
  const { revealVisible, resetReveal } = useReveal(lastTrick);
  
  // Card sorting state
  const [isCardsSorted, setIsCardsSorted] = useState<boolean>(false);
  const [originalCardOrder, setOriginalCardOrder] = useState<string[]>([]);
  
  
  
  // Use a ref to track if we're already attempting to reconnect
  const isReconnecting = useRef<boolean>(false);

  const { errorMessage, showError, clearError } = useErrorMessage();
  
  // Debounced action handler to prevent duplicate API calls
  const debounceAction = useCallback((actionKey: string, action: () => Promise<void>, delay: number = 500) => {
    // Clear any existing timer for this action
    if (actionDebounceTimers.current[actionKey]) {
      clearTimeout(actionDebounceTimers.current[actionKey]);
    }
    
    // Track when we last attempted this action
    const now = Date.now();
    const lastAttempt = lastRequestTimestamps[actionKey] || 0;
    
    // Use shorter delays for multi-card hands
    let adjustedDelay = delay;
    if (gameState?.cartas && gameState.cartas > 2) {
      // Reduce delays for hands with more cards
      adjustedDelay = Math.max(150, delay - (gameState.cartas - 2) * 75);
    }
    
    // If we just tried this action very recently, increase the debounce delay
    const timeGap = now - lastAttempt;
    if (timeGap < 800) {
      adjustedDelay = Math.min(800, adjustedDelay * 1.5);
    }
    
    // Set the last timestamp for this action
    setLastRequestTimestamps(prev => ({
      ...prev,
      [actionKey]: now
    }));
    
    // Set a new timer
    return new Promise<void>((resolve) => {
      actionDebounceTimers.current[actionKey] = setTimeout(async () => {
        try {
          await action();
          resolve();
        } catch (error) {
          console.error(`Action ${actionKey} failed:`, error);
          resolve();
        }
      }, adjustedDelay);
    });
  }, [lastRequestTimestamps, gameState?.cartas]);
  
  // Prevent auto-scrolling when component mounts
  useEffect(() => {
    // Prevent page from auto-scrolling to bottom
    if (typeof window !== 'undefined') {
      window.scrollTo(0, 0);
      // Also prevent any smooth scrolling behavior that might cause issues
      document.documentElement.style.scrollBehavior = 'auto';
      
      // Clean up on unmount
      return () => {
        document.documentElement.style.scrollBehavior = '';
      };
    }
  }, []); // Run only once on mount

  // Push-only socket: REST mutations broadcast versioned projected state;
  // here we join the room (authenticated by seat token) and apply pushes.
  // 'connect' fires on first connect and every reconnect, so joining and
  // refetching inside it restores the projected state mid-hand after a drop.
  useEffect(() => {
    if (!socket) return;

    const joinGameRoom = () => {
      socket.emit('join-game', {
        gameId,
        playerId,
        playerName: localStorage.getItem(`player_name_${playerId}`) || t('player_default', { id: playerId }),
        seatToken: seatTokenFor(gameId) || undefined,
      });
    };
    if (socket.connected) {
      joinGameRoom();
      setSocketReady(true);
    }

    const onConnect = () => {
      setLastSocketActivity(Date.now());
      setReconnectAttempts(0);
      setSocketReady(true);
      joinGameRoom(); // server replies with immediate projected state+version
      fetchInitialGameState();
    };
    const onDisconnect = () => setSocketReady(false);
    const onConnectError = () => {
      setSocketReady(false);
      setReconnectAttempts((prev) => prev + 1);
    };
    const onReconnect = () => {
      setLastSocketActivity(Date.now());
      setReconnectAttempts(0);
      setSocketReady(true);
      // 'connect' also fires and does the rejoin + refetch.
    };
    const onReconnectError = () => setReconnectAttempts((prev) => prev + 1);
    const onReconnectFailed = () => setSocketReady(false);

    const onGameStateUpdate = (data: any) => {
      applyPresence(data);
      if (!data?.gameState) return;
      setLastSocketActivity(Date.now());
      const prev = gameStateRef.current;
      if (!applyGameState(data.gameState, data.version)) return; // stale
      const newGameState = data.gameState;
      if (prev) {
        if (prev.current_round && newGameState.current_round &&
            newGameState.current_round > prev.current_round) {
          setRoundTransitionActive(true);
          setTimeout(() => setRoundTransitionActive(false), 3000);
        }
        const oldMesa = prev.mesa || [];
        const newMesa = newGameState.mesa || [];
        if (newMesa.length > oldMesa.length) {
          const lastPlayed = newMesa[newMesa.length - 1];
          if (Array.isArray(lastPlayed) && lastPlayed.length >= 2) {
            setLastPlayedCard({ playerId: lastPlayed[0], card: lastPlayed[1] });
            setTimeout(() => setLastPlayedCard(null), 2000);
          }
        }
        if (newGameState.last_round_winner &&
            newGameState.last_round_winner !== prev.last_round_winner) {
          setPrevRoundWinner(newGameState.last_round_winner);
          // No separate tie banner here: the result reveal / status banner
          // shows it once, driven by last_trick.is_tie. Inferring a tie
          // from cancelled_cards misfires on final-trick suit tiebreaks.
        }
        if (newGameState.multiplicador && newGameState.multiplicador > 1 &&
            (!prev.multiplicador || prev.multiplicador <= 1)) {
          handleTieNotification(newGameState.multiplicador, playerId === 1);
        }
      }
      updateGameStatus(newGameState);
    };

    const onPresenceUpdate = (data: any) => {
      if (data?.gameId && data.gameId !== gameId) return;
      applyPresence(data);
    };
    const onGameStarted = (data: any) => {
      applyPresence(data);
      if (data?.gameState && applyGameState(data.gameState, data.version)) {
        setLastSocketActivity(Date.now());
        updateGameStatus(data.gameState);
      }
    };
    const onLobbyReturned = (data: any) => {
      setLastSocketActivity(Date.now());
      if (typeof data?.version === 'number' &&
          data.version >= lastVersionRef.current.version) {
        lastVersionRef.current = { gameId, version: data.version };
      }
      onReturnToLobby?.();
    };
    const onActionError = (data: any) => {
      console.error('Server rejected action:', data);
      showError(data?.error || 'Action failed. Please try again.');
      setIsSubmittingBet(false);
      setIsPlayingCard(false);
      setClickedCardIndex(null);
    };

    socket.on('connect', onConnect);
    socket.on('disconnect', onDisconnect);
    socket.on('connect_error', onConnectError);
    socket.io.on('reconnect', onReconnect);
    socket.io.on('reconnect_error', onReconnectError);
    socket.io.on('reconnect_failed', onReconnectFailed);
    socket.on('game-state-update', onGameStateUpdate);
    socket.on('presence-update', onPresenceUpdate);
    socket.on('game-started', onGameStarted);
    socket.on('lobby-returned', onLobbyReturned);
    socket.on('action-error', onActionError);

    return () => {
      socket.off('connect', onConnect);
      socket.off('disconnect', onDisconnect);
      socket.off('connect_error', onConnectError);
      socket.io.off('reconnect', onReconnect);
      socket.io.off('reconnect_error', onReconnectError);
      socket.io.off('reconnect_failed', onReconnectFailed);
      socket.off('game-state-update', onGameStateUpdate);
      socket.off('presence-update', onPresenceUpdate);
      socket.off('game-started', onGameStarted);
      socket.off('lobby-returned', onLobbyReturned);
      socket.off('action-error', onActionError);
      Object.values(actionDebounceTimers.current).forEach((timer) => {
        if (timer) clearTimeout(timer);
      });
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [socket, gameId, playerId]);

  // Fetch initial game state ONLY ONCE when component mounts
  useEffect(() => {
    fetchInitialGameState();
  }, [gameId]); // Only run when gameId changes

  // Pure-read fetch (mount, reconnect, manual recovery, fallback poll).
  // Version guard in applyGameState drops anything stale.
  const fetchGameState = async () => {
    if (syncInProgressRef.current) return;
    try {
      syncInProgressRef.current = true;
      const response = await fetch(`/api/game-state/${gameId}`, {
        headers: {
          ...seatHeaders(gameId),
          ...(etagRef.current ? { 'If-None-Match': etagRef.current } : {}),
        },
      });
      if (response.status === 304) {
        setLastSocketActivity(Date.now());
      } else if (response.ok) {
        etagRef.current = response.headers.get('ETag');
        const data = await response.json();
        applyPresence(data);
        if (data.game_state && applyGameState(data.game_state, data.version)) {
          updateGameStatus(data.game_state);
        }
      } else if (response.status !== 404) {
        // 404 = game not started yet, expected during initialization.
        console.error('Failed to fetch game state:', response.status);
      }
    } catch (error) {
      console.error('Error fetching game state:', error);
    } finally {
      syncInProgressRef.current = false;
    }
  };
  const fetchInitialGameState = fetchGameState;

  // Fallback polling: socket push is primary, but playtest showed a
  // connected-but-stale client could sit 5-10s behind. While a hand is
  // active and the tab is visible, poll every 2s — unchanged state is a
  // cheap ETag 304, and a missed push self-heals within ~2s instead of
  // waiting for a 20s staleness threshold. ~0.5 req/s/player on Render
  // free tier is fine at friends scale.
  useEffect(() => {
    if (!gameId || !playerId) return;
    const interval = setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;
      const estado = gameStateRef.current?.estado;
      const active = estado === 'apostas' || estado === 'jogando' || estado === 'round_over';
      if (active || !socket?.connected) {
        fetchGameState();
      }
    }, 2000);
    return () => clearInterval(interval);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [socket, gameId, playerId]);

  // Manual recovery check: apply the server snapshot if we are behind.
  const checkStateSynchronization = async () => {
    try {
      const response = await fetch(`/api/game-state/${gameId}`, { headers: seatHeaders(gameId) });
      if (!response.ok) return;
      const data = await response.json();
      if (data.status === 'success' && data.game_state) {
        const local = gameStateRef.current;
        const serverState = data.game_state;
        const isStuck = !local ||
          Math.abs((serverState.current_round || 0) - (local.current_round || 0)) > 1 ||
          Math.abs((serverState.current_hand || 0) - (local.current_hand || 0)) > 1 ||
          (serverState.estado === 'terminado' && local.estado !== 'terminado') ||
          (serverState.estado === 'aguardando' && local.estado !== 'aguardando');
        if (isStuck && applyGameState(serverState, data.version)) {
          updateGameStatus(serverState);
          showError('Game state synchronized - you were behind!', 3000);
        }
      }
    } catch (error) {
      console.error('Error checking state synchronization:', error);
    }
  };

  // Check if it's a one-card hand
  const isOneCardHand = gameState?.cartas === 1;

  // Start a new round (host only). REST is authoritative and works even
  // if the socket is down; the idempotency key is reused while this exact
  // start is pending so a double-click deals one hand.
  const startRound = async () => {
    const signature = `start-round:${gameId}:${gameState?.current_hand ?? 0}`;
    try {
      const response = await fetch(`/api/start-round/${gameId}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...seatHeaders(gameId),
          'x-idempotency-key': pendingIdempotencyKey(signature),
        },
        body: JSON.stringify({ player_id: playerId }),
      });
      const data = await response.json().catch(() => ({}));
      clearPendingIdempotencyKey(signature);
      if (response.ok && data.game_state) {
        if (applyGameState(data.game_state, data.version)) {
          updateGameStatus(data.game_state);
        }
      } else {
        showError(`Failed to start round: ${data.error || 'Unknown error'}`);
      }
    } catch (error) {
      // No response: keep the pending key so a retry is the same action.
      console.error('Error starting round:', error);
      showError('Error starting round. Please check your connection and try again.');
    }
  };

  // Make a bet. Signature includes hand context so a kept key (network
  // failure) can never swallow the same bet value in a later hand.
  const makeBet = async (betValue: number) => {
    if (isSubmittingBet) return;
    clearError();
    setIsSubmittingBet(true);
    const signature = `make-bet:${gameId}:${playerId}:${gameState?.current_hand ?? 0}:${betValue}`;
    try {
      const response = await fetch(`/api/make-bet/${gameId}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...seatHeaders(gameId),
          'x-idempotency-key': pendingIdempotencyKey(signature),
        },
        body: JSON.stringify({ player_id: playerId, bet: betValue }),
      });
      const data = await response.json().catch(() => ({}));
      clearPendingIdempotencyKey(signature);
      if (response.ok && data.game_state) {
        if (applyGameState(data.game_state, data.version)) {
          updateGameStatus(data.game_state);
        }
      } else {
        showError(`Failed to make bet: ${data.error || 'Unknown error'}`);
      }
    } catch (error) {
      console.error('Error making bet:', error);
      showError('Error making bet. Please check your connection and try again.');
    } finally {
      setIsSubmittingBet(false);
    }
  };

  // Play a card. Signature includes hand/round/mesa so replaying the same
  // hand index on the next trick is a fresh action, never a "duplicate".
  const playCard = async (cardIndex: number) => {
    if (isPlayingCard) return;
    clearError();
    setIsPlayingCard(true);
    setClickedCardIndex(cardIndex);
    const signature = `play-card:${gameId}:${playerId}:${gameState?.current_hand ?? 0}:${gameState?.current_round ?? 0}:${gameState?.mesa?.length ?? 0}:${cardIndex}`;
    try {
      const response = await fetch(`/api/play-card/${gameId}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...seatHeaders(gameId),
          'x-idempotency-key': pendingIdempotencyKey(signature),
        },
        body: JSON.stringify({ player_id: playerId, card_index: cardIndex }),
      });
      const data = await response.json().catch(() => ({}));
      clearPendingIdempotencyKey(signature);
      if (response.ok && data.game_state) {
        if (applyGameState(data.game_state, data.version)) {
          updateGameStatus(data.game_state);
        }
      } else {
        showError(`Failed to play card: ${data.error || 'Unknown error'}`);
      }
    } catch (error) {
      console.error('Error playing card:', error);
      showError('Error playing card. Please check your connection and try again.');
    } finally {
      setIsPlayingCard(false);
      setClickedCardIndex(null);
    }
  };

  // Check if it's the current player's turn
  const isPlayerTurn = () => {
    if (!gameState?.ordem_jogada || gameState.current_player_idx === undefined) {
      console.log('isPlayerTurn: No ordem_jogada or current_player_idx');
      return false;
    }
    
    const currentPlayer = gameState.ordem_jogada[gameState.current_player_idx];
    const isMyTurn = currentPlayer === playerId;
    
    if (gameState.estado === 'apostas') {
      console.log('Turn check:', {
        playerId,
        currentPlayerIdx: gameState.current_player_idx,
        ordemJogada: gameState.ordem_jogada,
        currentPlayer,
        isMyTurn,
        myBetPlaced: gameState.palpites?.[playerId] !== undefined
      });
    }
    
    return isMyTurn;
  };

  // Handle new game creation (return to lobby)
  const handleNewGame = async () => {
    if (!gameId || !playerId) return;
    
    try {
      const response = await fetch(`/api/return-to-lobby/${gameId}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
            ...seatHeaders(gameId),
        },
        body: JSON.stringify({ player_id: playerId }),
      });
      
      const data = await response.json();
      if (data.status === 'success') {
        if (onReturnToLobby) {
          onReturnToLobby();
        }
      } else {
        console.error('Failed to return to lobby:', data.error);
      }
    } catch (error) {
      console.error('Error returning to lobby:', error);
    }
  };

  // Manual recovery function for stuck players
  const manualRecover = async () => {
    console.log('Manual recovery initiated by player');
    
    try {
      // 1. Force state synchronization
      await checkStateSynchronization();
      
      // 2. Rejoin game room
      if (socket && socket.connected) {
        socket.emit('leave-game', { gameId, playerId });
        setTimeout(() => {
          socket.emit('join-game', {
            gameId,
            playerId,
            playerName: localStorage.getItem(`player_name_${playerId}`) || t('player_default', { id: playerId }),
          seatToken: seatTokenFor(gameId) || undefined,
          });
        }, 500);
      }
      
      // 3. Force fresh state fetch
      setTimeout(() => {
        fetchInitialGameState();
      }, 1000);
      
      showError('Recovery attempted - refreshing game state...', 3000);
    } catch (error) {
      console.error('Manual recovery failed:', error);
      showError('Recovery failed. Try refreshing the page.', 5000);
    }
  };

  // Check if current player is the host
  const isHost = () => {
    // Primary check: use host_id if available
    if (gameState?.host_id !== undefined) {
      return gameState.host_id === playerId;
    }
    
    // Fallback: assume player 1 is the host (typical convention)
    return playerId === 1;
  };

  // Loading state
  if (!gameState) {
    return <LoadingGame gameId={gameId} socketReady={socketReady} />;
  }

  // Result reveal: if the server already advanced (mesa cleared) but we
  // have not yet shown the last trick for its minimum display time,
  // render the preserved snapshot + result banner instead of an empty
  // table. Once the next trick's first card lands, mesa is non-empty
  // and this no longer applies.
  const showingReveal =
    revealVisible && !!lastTrick && (!gameState.mesa || gameState.mesa.length === 0) &&
    gameState.estado === 'jogando';
  const displayMesa = showingReveal ? lastTrick!.mesa : gameState.mesa;
  // Tiebreaker-resolved final trick: no card is "cancelled" on screen.
  const tiebreakerResolved =
    gameState.tie_resolved_by_tiebreaker || lastTrick?.tie_resolved_by_tiebreaker;
  const displayCancelled = tiebreakerResolved
    ? []
    : showingReveal ? lastTrick!.cancelled_cards : gameState.cancelled_cards;
  const displayWinningBy = showingReveal || tiebreakerResolved
    ? (lastTrick?.winner ?? gameState.winning_card_played_by)
    : gameState.winning_card_played_by;
  const winnerName = lastTrick?.winner != null
    ? gameState.player_names[lastTrick.winner] || t('player_default', { id: lastTrick.winner })
    : '';
  // Between hands / game over, both screens get the same result banner
  // for the reveal window (previously host saw only "waiting" in red and
  // the guest a wrong tie banner). A final trick never ties.
  const showingHandResult =
    revealVisible && !!lastTrick && !lastTrick.is_tie &&
    (gameState.estado === 'aguardando' || gameState.estado === 'terminado');
  const revealMessage = showingReveal
    ? lastTrick!.is_tie
      ? t('round_tied_next_worth_more', { multiplier: lastTrick!.multiplicador })
      : t('round_winner_next_round', { name: winnerName })
    : showingHandResult
      ? t('round_winner', { player: winnerName })
      : null;

  return (
    <div className={styles.gameContainer}>
      <GameHeader gameId={gameId} gameState={gameState} onLeaveGame={onLeaveGame} />

      <ErrorBanner errorMessage={errorMessage} clearError={clearError} />

      {/* PlayerList Component */}
      <PlayerList 
        players={gameState?.players || []}
        playerNames={gameState?.player_names || {}}
        lives={gameState?.vidas || {}}
        currentPlayerId={playerId}
        gameState={gameState?.estado || ''}
        currentPlayerIdx={gameState?.current_player_idx}
        ordemJogada={gameState?.ordem_jogada}
        lastRoundWinner={gameState?.last_round_winner}
        lastTrickWinner={gameState?.last_trick_winner}
        dealer={gameState?.dealer}
        inactivePlayers={onlinePlayerIds
          ? (gameState?.players || []).filter((id) => !onlinePlayerIds.includes(id))
          : gameState?.inactive_players}
        palpites={gameState?.palpites}
        vitorias={gameState?.vitorias}
      />

      {/* GameBoard Component */}
      <GameBoard 
        cartaMeio={gameState?.carta_meio}
        manilha={gameState?.manilha}
        mesa={displayMesa}
        playerNames={gameState?.player_names || {}}
        playerId={playerId}
        gameState={gameState?.estado || ''}
        isOneCardHand={isOneCardHand}
        allHands={gameState?.maos}
        players={gameState?.players || []}
        lastPlayedCard={lastPlayedCard}
        winningCardPlayedBy={displayWinningBy}
        currentRound={gameState?.current_round}
        totalCards={gameState?.cartas}
        cancelledCards={displayCancelled}
        tieResolvedByTiebreaker={gameState?.tie_resolved_by_tiebreaker}
      />

      <NotificationArea
        revealMessage={revealMessage}
        gameStatusKey={gameStatusKey}
        gameStatusParams={gameStatusParams}
        notificationType={notificationType}
        roundEndMessage={roundEndMessage}
        waitingMsgKey={waitingMsgKey}
        waitingMsgParams={waitingMsgParams}
      />

      {gameState?.estado === 'aguardando' && isHost() && (
        <div className={styles.actionContainer}>
          <button 
            onClick={startRound} 
            className={styles.actionButton}
          >
            {gameState?.last_trick ? t('start_next_hand') : t('start_game')}
          </button>
        </div>
      )}

      {/* Betting Panel Component */}
      <BettingPanel 
        gameState={gameState?.estado || ''}
        isMyTurn={isPlayerTurn()}
        maxBet={gameState?.cartas || 1}
        currentTotal={gameState?.soma_palpites || 0}
        isLastPlayerToBet={(() => {
          const currentPlayerIdx = gameState?.current_player_idx || 0;
          const totalPlayersInBettingRound = gameState?.ordem_jogada?.length || 0;
          return currentPlayerIdx === (totalPlayersInBettingRound - 1);
        })()}
        onMakeBet={makeBet}
        isSubmittingBet={isSubmittingBet}
      />

      {/* Player Hand Component */}
      <PlayerHand
        cards={gameState?.maos?.[playerId] || []}
        handCount={gameState?.hand_counts?.[playerId] ?? gameState?.maos?.[playerId]?.length ?? 0}
        manilha={gameState?.manilha}
        gameState={gameState?.estado || ''}
        isMyTurn={isPlayerTurn()}
        isPlayingCard={isPlayingCard}
        isOneCardHand={isOneCardHand}
        clickedCardIndex={clickedCardIndex}
        onPlayCard={playCard}
      />

      <GameOverPanel
        gameState={gameState}
        isHost={isHost()}
        onReturnToLobby={onReturnToLobby}
        onLeaveGame={onLeaveGame}
      />
    </div>
  );
} 