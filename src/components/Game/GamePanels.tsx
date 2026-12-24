// Presentational Game panels (extracted Phase 3 from index.tsx, JSX
// unchanged): loading screen, header, error banner, notification area,
// game-over results.
import React from 'react';
import { useLanguage } from '../../../contexts/LanguageContext';
import styles from '../../../styles/Game.module.css';
import type { GameState } from './types';
import type { NotificationType } from './hooks';

export function LoadingGame({ gameId, socketReady }: { gameId: string; socketReady: boolean }) {
  return (
    <div className={styles.gameContainer}>
      <div style={{
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'center',
        minHeight: '50vh',
        color: 'white'
      }}>
        <div style={{ fontSize: '2rem', marginBottom: '1rem' }}>🎮</div>
        <h2>Loading game...</h2>
        <p style={{ color: '#ccc' }}>Connecting to game {gameId}</p>

        {/* Connection status indicator */}
        <div style={{
          marginTop: '1rem',
          padding: '0.5rem 1rem',
          borderRadius: '20px',
          backgroundColor: socketReady ? '#065f46' : '#7f1d1d',
          color: 'white',
          fontSize: '0.9rem'
        }}>
          {socketReady ? '🟢 Connected' : '🔴 Connecting...'}
        </div>

        {/* Additional status for long loading times */}
        {socketReady && (
          <p style={{
            marginTop: '1rem',
            color: '#999',
            fontSize: '0.9rem',
            textAlign: 'center',
            maxWidth: '300px'
          }}>
            Game is starting... This may take a few seconds while the game state is being initialized.
          </p>
        )}
      </div>
    </div>
  );
}

export function GameHeader({
  gameId,
  gameState,
  onLeaveGame,
}: {
  gameId: string;
  gameState: GameState;
  onLeaveGame: () => void;
}) {
  const { t } = useLanguage();
  return (
    <div className={styles.header}>
      <h2>{t('game_room', { id: gameId })}</h2>
      <div className={styles.gameInfo}>
        {gameState?.current_hand !== undefined && gameState.current_hand >= 0 && (
          <p className={styles.handInfo}>{t('hand', { number: gameState.current_hand + 1 })}</p>
        )}
        {gameState?.current_round !== undefined && gameState.current_round > 0 && gameState?.cartas !== undefined && gameState.cartas > 0 && (
          <p className={styles.roundInfo}>{t('round', { current: gameState.current_round, total: gameState.cartas })}</p>
        )}
        {gameState?.multiplicador && gameState.multiplicador > 1 && (
          <p className={styles.multiplier}>
            {t('multiplier', { value: gameState.multiplicador })}
          </p>
        )}
      </div>

      <div className={styles.leaveButtonContainer}>
        <button onClick={onLeaveGame} className={styles.leaveButton}>
          {t('leave_game')}
        </button>
      </div>
    </div>
  );
}

export function ErrorBanner({
  errorMessage,
  clearError,
}: {
  errorMessage: string;
  clearError: () => void;
}) {
  if (!errorMessage) return null;
  return (
    <div className={styles.errorContainer}>
      <div className={styles.errorMessage}>
        <span>{errorMessage}</span>
        <button onClick={clearError} className={styles.errorCloseButton}>
          ×
        </button>
      </div>
    </div>
  );
}

const notificationClass = (notificationType: NotificationType): string => {
  switch (notificationType) {
    case 'turn': return styles.turnNotification;
    case 'waiting': return styles.waitingNotification;
    case 'gameState': return styles.gameStateNotification;
    case 'nextHand': return styles.nextHandNotification;
    default: return '';
  }
};

// Consolidated notification area - prevent overlapping notifications.
// Always rendered (reserved height) so banners appearing/clearing
// don't shift the hand up/down and jump the scroll position.
export function NotificationArea({
  revealMessage,
  gameStatusKey,
  gameStatusParams,
  notificationType,
  roundEndMessage,
  waitingMsgKey,
  waitingMsgParams,
}: {
  revealMessage: string | null;
  gameStatusKey: string;
  gameStatusParams: Record<string, string | number>;
  notificationType: NotificationType;
  roundEndMessage: string | null;
  waitingMsgKey: string;
  waitingMsgParams: Record<string, string | number>;
}) {
  const { t } = useLanguage();
  return (
    <>
      <div className={styles.notificationArea}>
        {revealMessage ? (
          <div className={`${styles.gameStatus} ${styles.nextHandNotification}`}>
            <p>{revealMessage}</p>
          </div>
        ) : gameStatusKey && (
          <div className={`${styles.gameStatus} ${notificationClass(notificationType)}`}>
            <p>{t(gameStatusKey, gameStatusParams)}</p>
          </div>
        )}

        {roundEndMessage && (
          <div className={`${styles.roundEndMessage} ${styles.gameStateNotification}`}>
            <p>{roundEndMessage}</p>
          </div>
        )}
      </div>

      <div
        className={styles.waitingMsg}
        style={waitingMsgKey ? undefined : { visibility: 'hidden' }}
        aria-hidden={!waitingMsgKey}
      >
        <p>{waitingMsgKey ? t(waitingMsgKey, waitingMsgParams) : ' '}</p>
      </div>
    </>
  );
}

export function GameOverPanel({
  gameState,
  isHost,
  onReturnToLobby,
  onLeaveGame,
}: {
  gameState: GameState;
  isHost: boolean;
  onReturnToLobby?: () => void;
  onLeaveGame: () => void;
}) {
  const { t } = useLanguage();
  if (gameState?.estado !== 'terminado') return null;
  return (
    <div className={styles.gameOver}>
      <h2>{t('game_over')}</h2>
      <div className={styles.finalResults}>
        <h3>{t('final_results')}</h3>
        {gameState.players.map(id => (
          <div
            key={id}
            className={`${styles.resultRow} ${gameState.eliminados?.includes(id) ? styles.eliminated : styles.winner}`}
          >
            <span className={styles.resultName}>
              {gameState.player_names[id]}:
            </span>
            <span className={styles.resultLives}>
              {gameState.vidas[id] <= 0 ? t('eliminated') : `${gameState.vidas[id]} ${t('lives')}`}
            </span>
            {!gameState.eliminados?.includes(id) && (
              <span className={styles.winnerBadge}> 🏆 {t('winner')}</span>
            )}
          </div>
        ))}
      </div>
      <div className={styles.gameOverButtons}>
        {isHost && onReturnToLobby && (
          <button className={styles.actionButton} onClick={onReturnToLobby}>
            {t('new_game')}
          </button>
        )}
        <button className={styles.leaveButton} onClick={onLeaveGame}>
          {t('leave_game')}
        </button>
      </div>
    </div>
  );
}
