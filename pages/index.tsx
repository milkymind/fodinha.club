import { useState, useEffect, useRef, useContext } from 'react';
import Head from 'next/head';
import styles from '../styles/Home.module.css';
import Game from '../src/components/Game/index';
import { useLanguage } from '../contexts/LanguageContext';
import { SocketContext } from '../contexts/SocketContext';

import { useGuest } from '../contexts/GuestContext';
import AuthWrapper from '../components/AuthWrapper';
import UsernameSetup from '../components/UsernameSetup';
import Logo from '../components/Logo';
import HeaderLogo from '../components/HeaderLogo';
import { useUser } from '@clerk/nextjs';
import { clerkEnabled } from '../lib/clerk-config';
import { saveSeat, loadSeat, clearSeat, seatHeaders, seatTokenFor, pendingIdempotencyKey, clearPendingIdempotencyKey } from '../lib/seat-client';

interface LobbyInfo {
  players: { id: number; name: string }[];
  maxPlayers: number;
  lives: number;
  startFrom?: 'one' | 'max';
  gameStarted?: boolean;
  gameState?: any;
  onlinePlayerIds?: number[];
}

function HomeInner({ user, isLoaded }: { user: any; isLoaded: boolean }) {
  const { t } = useLanguage();
  const { isGuest, guestName } = useGuest();
  const socket = useContext(SocketContext);
  const [gameId, setGameId] = useState<string>('');
  const [playerId, setPlayerId] = useState<number | null>(null);
  const [playerName, setPlayerName] = useState<string>('');
  const [joinGameId, setJoinGameId] = useState<string>('');
  const [error, setError] = useState<string>('');
  const [lives, setLives] = useState<number>(3);
  const [startFrom, setStartFrom] = useState<'one' | 'max'>('one');
  const [lobbyInfo, setLobbyInfo] = useState<LobbyInfo | null>(null);
  const [gameStarted, setGameStarted] = useState<boolean>(false);
  const pollingRef = useRef<NodeJS.Timeout | null>(null);
  // Version guard: ignore lobby payloads older than the last applied
  // store version for this game (equal is an idempotent refresh).
  const lastLobbyVersionRef = useRef<{ gameId: string; version: number }>({ gameId: '', version: 0 });
  const applyLobby = (lobby: any, version?: number, gid: string = gameId): boolean => {
    if (!lobby) return false;
    if (typeof version === 'number') {
      if (lastLobbyVersionRef.current.gameId !== gid) {
        lastLobbyVersionRef.current = { gameId: gid, version: 0 };
      }
      if (version < lastLobbyVersionRef.current.version) return false;
      lastLobbyVersionRef.current = { gameId: gid, version };
    }
    setLobbyInfo(lobby);
    return true;
  };
  const [showUsernameSetup, setShowUsernameSetup] = useState<boolean>(false);
  // Pending create/join: first create after Render free-tier sleep can
  // take ~10s (cold start); show progress + block double-clicks.
  const [creating, setCreating] = useState<boolean>(false);
  const [joining, setJoining] = useState<boolean>(false);

  // Set default player name from user when loaded or from guest name
  useEffect(() => {
    // Leave name field empty for customization - removed automatic defaults
    // Users can enter their own preferred names
  }, [isLoaded, user, playerName, isGuest, guestName]);

  // Update player name when transitioning from guest to authenticated
  useEffect(() => {
    // Leave name field empty for customization - removed automatic defaults
    // Users can enter their own preferred names
  }, [isLoaded, user, isGuest, playerName, guestName]);

  // Restore a saved seat after a page refresh: if the lobby still exists
  // and our seat is still in it, rejoin as the same player.
  useEffect(() => {
    const seat = loadSeat();
    if (!seat) return;
    (async () => {
      try {
        const response = await fetch(`/api/lobby-info/${seat.gameId}?playerId=${seat.playerId}`, {
          headers: { 'x-seat-token': seat.seatToken },
        });
        const data = await response.json();
        if (
          data.status === 'success' &&
          data.lobby?.players?.some((p: any) => p.id === seat.playerId)
        ) {
          setGameId(seat.gameId);
          setPlayerId(seat.playerId);
          if (seat.playerName) setPlayerName(seat.playerName);
          applyLobby(data.lobby, data.version, seat.gameId);
          setGameStarted(!!data.lobby.gameStarted);
        } else {
          clearSeat();
        }
      } catch {
        // network hiccup: keep the saved seat for a later retry
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleUsernameSet = (username: string) => {
    setShowUsernameSetup(false);
  };

  const createGame = async () => {
    if (creating) return;
    setCreating(true);
    try {
      setError('');
      const response = await fetch('/api/create-game', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ 
          player_name: playerName,
          lives: lives,
          start_from: startFrom 
        }),
      });
      const data = await response.json();
      if (data.status === 'success') {
        if (data.seat_token) {
          saveSeat({ gameId: data.game_id, playerId: data.player_id, seatToken: data.seat_token, playerName });
        }
        setGameId(data.game_id);
        setPlayerId(data.player_id);
        applyLobby(data.lobby, data.version, data.game_id);
        setError('');
      } else {
        setError(data.error || t('failed_to_create'));
      }
    } catch (error) {
      console.error('Error creating game:', error);
      setError(t('failed_to_connect'));
    } finally {
      setCreating(false);
    }
  };

  const joinGame = async (id: string) => {
    if (joining) return;
    setJoining(true);
    try {
      setError('');
      const response = await fetch(`/api/join-game/${id}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ player_name: playerName }),
      });
      const data = await response.json();
      if (data.status === 'success') {
        if (data.seat_token) {
          saveSeat({ gameId: id, playerId: data.player_id, seatToken: data.seat_token, playerName });
        }
        setPlayerId(data.player_id);
        setGameId(id);
        applyLobby(data.lobby, data.version, id);
        setError('');
      } else {
        setError(data.error || t('failed_to_join'));
      }
    } catch (error) {
      console.error('Error joining game:', error);
      setError(t('failed_to_connect'));
    } finally {
      setJoining(false);
    }
  };

  const handleLeaveGame = async () => {
    // If we're in a game/lobby, properly remove the player from the server
    if (gameId && playerId) {
      try {
        console.log(`Player ${playerId} leaving game ${gameId}`);
        
        // Call the leave-game API to properly remove player from lobby
        const response = await fetch(`/api/leave-game/${gameId}`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...seatHeaders(gameId),
          },
          body: JSON.stringify({ player_id: playerId }),
        });
        
        const data = await response.json();
        if (data.status === 'success') {
          console.log(`Successfully left game ${gameId}. Players remaining: ${data.players_remaining}`);
        } else {
          console.error('Failed to leave game:', data.error);
        }
      } catch (error) {
        console.error('Error leaving game:', error);
      }
      
      // Also emit socket leave event for real-time cleanup
      if (socket) {
        socket.emit('leave-game', { gameId, playerId });
      }
    }
    
    // Clear local state
    clearSeat();
    setGameId('');
    setPlayerId(null);
    setJoinGameId('');
    setLobbyInfo(null);
    lastLobbyVersionRef.current = { gameId: '', version: 0 };
    setGameStarted(false);
    setError('');
    if (pollingRef.current) {
      clearInterval(pollingRef.current);
      pollingRef.current = null;
    }
  };

  const handleReturnToLobby = async () => {
    if (!gameId || !playerId) return;
    const isHost = lobbyInfo?.players?.[0]?.id === playerId;
    if (isHost) {
      // Host resets the game server-side; the response (and the
      // lobby-returned/lobby-updated socket push) carry the new lobby.
      try {
        const response = await fetch(`/api/return-to-lobby/${gameId}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...seatHeaders(gameId) },
          body: JSON.stringify({ player_id: playerId }),
        });
        const data = await response.json();
        if (data.status === 'success') {
          setGameStarted(false);
          if (data.lobby) applyLobby(data.lobby, data.version);
        } else {
          console.error('Failed to return to lobby:', data.error);
          setError(data.error || 'Failed to return to lobby');
        }
      } catch (error) {
        console.error('Error returning to lobby:', error);
        setError('Failed to return to lobby');
      }
    } else {
      // Non-host: the lobby-returned socket event brought us here; fetch
      // the current lobby once (pure read, no cleanup side effects).
      setGameStarted(false);
      try {
        const lobbyResponse = await fetch(`/api/lobby-info/${gameId}`, { headers: seatHeaders(gameId) });
        const lobbyData = await lobbyResponse.json();
        if (lobbyData.status === 'success') applyLobby(lobbyData.lobby, lobbyData.version);
      } catch (error) {
        console.error('Error refreshing lobby info:', error);
      }
    }
  };

  // Socket push (lobby-updated) is primary; fallback poll every 2s with
  // ETag (unchanged = cheap 304) so a missed push — join, leave, game
  // start — self-heals in ~2s instead of sitting stale for 15s
  // (playtest round 2: host saw guest join ~8s late).
  const lobbyEtagRef = useRef<string | null>(null);
  useEffect(() => {
    if (gameId && playerId && !gameStarted) {
      const poll = async () => {
        if (typeof document !== 'undefined' && document.hidden) return;
        try {
          const response = await fetch(`/api/lobby-info/${gameId}?light=1`, {
            headers: {
              ...seatHeaders(gameId),
              ...(lobbyEtagRef.current ? { 'If-None-Match': lobbyEtagRef.current } : {}),
            },
          });
          if (response.status === 304) return;
          const data = await response.json();
          if (data.status === 'success') {
            lobbyEtagRef.current = response.headers.get('ETag');
            if (applyLobby(data.lobby, data.version) && data.lobby.gameStarted) {
              setGameStarted(true);
            }
          }
        } catch (e) {
          // ignore
        }
      };
      poll();
      pollingRef.current = setInterval(poll, 2000);
      return () => {
        if (pollingRef.current) clearInterval(pollingRef.current);
      };
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [gameId, playerId, gameStarted]);

  // Join the game room (push-only socket) and apply versioned lobby pushes.
  // 'connect' fires on first connect AND every reconnect, so joining inside
  // it restores presence + immediate projected state after a drop.
  useEffect(() => {
    if (gameId && playerId && !gameStarted && socket) {
      const joinRoom = () => {
        socket.emit('join-game', {
          gameId,
          playerId,
          playerName: playerName || t('player_default', { id: playerId }),
          seatToken: seatTokenFor(gameId) || undefined,
        });
      };
      if (socket.connected) joinRoom();
      socket.on('connect', joinRoom);

      const refreshLobby = () => {
        fetch(`/api/lobby-info/${gameId}`, { headers: seatHeaders(gameId) })
          .then((response) => response.json())
          .then((lobbyData) => {
            if (lobbyData.status === 'success' && applyLobby(lobbyData.lobby, lobbyData.version)) {
              if (lobbyData.lobby.gameStarted) setGameStarted(true);
            }
          })
          .catch((error) => console.error('Error refreshing lobby:', error));
      };

      const handleLobbyUpdate = (data: any) => {
        if (data.gameId !== gameId) return;
        if (data.lobby) {
          if (applyLobby(data.lobby, data.version) && data.lobby.gameStarted) {
            setGameStarted(true);
          }
        } else {
          refreshLobby();
        }
      };
      const handlePresenceUpdate = (data: any) => {
        if (data?.gameId && data.gameId !== gameId) return;
        if (Array.isArray(data?.onlinePlayerIds)) {
          setLobbyInfo((prev) => prev ? { ...prev, onlinePlayerIds: data.onlinePlayerIds } : prev);
        }
      };
      const handlePresence = (data: any) => {
        // player-joined/left/disconnected: presence only; the authoritative
        // player list arrives via lobby-updated, this fetch is a fallback.
        if (data?.gameId && data.gameId !== gameId) return;
        refreshLobby();
      };
      const handleGameStarted = (data: any) => {
        if (data.gameId && data.gameId !== gameId) return;
        if (typeof data.version === 'number') {
          if (lastLobbyVersionRef.current.gameId === gameId &&
              data.version < lastLobbyVersionRef.current.version) return;
          lastLobbyVersionRef.current = { gameId, version: data.version };
        }
        setGameStarted(true);
      };
      const handleGameStateUpdate = (data: any) => {
        // A game-state push while sitting in the lobby means the game
        // started (return-to-lobby no longer emits game-state-update).
        if (data.gameId && data.gameId !== gameId) return;
        if (data.gameState) handleGameStarted(data);
      };

      socket.on('lobby-updated', handleLobbyUpdate);
      socket.on('presence-update', handlePresenceUpdate);
      socket.on('player-joined', handlePresence);
      socket.on('player-disconnected', handlePresence);
      socket.on('player-left', handlePresence);
      socket.on('game-started', handleGameStarted);
      socket.on('game-state-update', handleGameStateUpdate);

      return () => {
        socket.off('connect', joinRoom);
        socket.off('lobby-updated', handleLobbyUpdate);
        socket.off('presence-update', handlePresenceUpdate);
        socket.off('player-joined', handlePresence);
        socket.off('player-disconnected', handlePresence);
        socket.off('player-left', handlePresence);
        socket.off('game-started', handleGameStarted);
        socket.off('game-state-update', handleGameStateUpdate);
        // Deliberately NO socket 'leave-game' here: this cleanup runs on
        // the lobby->game transition, and the leave could be processed
        // after the Game component's re-join, kicking the socket out of
        // the room for the whole game (in-game pushes missed, updates
        // rode the fallback poll, lobby-returned never arrived).
        // Explicit leaving is handleLeaveGame's job.
      };
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [gameId, playerId, gameStarted, socket, playerName]);

  // lobby-returned push handled at page level in BOTH phases (the Game
  // component also listens, but this guarantees the transition even if
  // that listener is gone). Payload carries the projected lobby.
  useEffect(() => {
    if (!gameId || !playerId || !socket) return;
    const onLobbyReturned = (data: any) => {
      if (data?.gameId && data.gameId !== gameId) return;
      if (data?.lobby) applyLobby(data.lobby, data.version);
      setGameStarted(false);
    };
    socket.on('lobby-returned', onLobbyReturned);
    return () => {
      socket.off('lobby-returned', onLobbyReturned);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [gameId, playerId, socket]);

  // Fallback for a missed lobby-returned push: poll lobby-info every 2s
  // (ETag 304 when unchanged). A single detection suffices — the version
  // guard makes it unambiguous: return-to-lobby commits a version newer
  // than anything seen while the game was running, and gameStarted only
  // flips false via that transition. (Was 20s x 2 detections = up to 40s
  // stranded on the game-over screen, playtest round 2.)
  useEffect(() => {
    if (gameId && playerId && gameStarted) {
      const pollForLobbyReturn = async () => {
        if (typeof document !== 'undefined' && document.hidden) return;
        try {
          const response = await fetch(`/api/lobby-info/${gameId}?light=1`, {
            headers: {
              ...seatHeaders(gameId),
              ...(lobbyEtagRef.current ? { 'If-None-Match': lobbyEtagRef.current } : {}),
            },
          });
          if (response.status === 304) return;
          const data = await response.json();
          if (data.status === 'success') {
            lobbyEtagRef.current = response.headers.get('ETag');
            if (!data.lobby.gameStarted &&
                typeof data.version === 'number' &&
                data.version > lastLobbyVersionRef.current.version) {
              applyLobby(data.lobby, data.version);
              setGameStarted(false);
            } else if (typeof data.version === 'number' &&
                       data.version > lastLobbyVersionRef.current.version) {
              lastLobbyVersionRef.current = { gameId, version: data.version };
            }
          }
        } catch (e) {
          // ignore; next tick retries
        }
      };
      const pollInterval = setInterval(pollForLobbyReturn, 2000);
      return () => clearInterval(pollInterval);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [gameId, playerId, gameStarted]);

  // Start game handler (host only). Idempotency key is reused while the
  // same start is pending, so a double-click starts exactly one game.
  const handleStartGame = async () => {
    if (!gameId) return;
    const signature = `start-game:${gameId}`;
    try {
      const response = await fetch(`/api/start-game/${gameId}`, {
        method: 'POST',
        headers: { ...seatHeaders(gameId), 'x-idempotency-key': pendingIdempotencyKey(signature) },
      });
      const data = await response.json();
      clearPendingIdempotencyKey(signature);
      if (data.status === 'success') {
        if (typeof data.version === 'number') {
          lastLobbyVersionRef.current = { gameId, version: data.version };
        }
        setGameStarted(true);
      } else {
        setError(data.error || t('failed_to_create'));
      }
    } catch (e) {
      // No response: keep the pending key so a retry is the same action.
      setError(t('failed_to_create'));
    }
  };

  // Show Game component if started
  if ((gameId && playerId) && gameStarted) {
    return (
      <AuthWrapper gameId={gameId} playerId={playerId}>
        <Head>
          <title>{process.env.NODE_ENV === 'development' ? 'FODINHA.CLUB LOCAL' : 'FODINHA.CLUB'}</title>
        </Head>
        <Game
          gameId={gameId}
          playerId={playerId}
          onLeaveGame={handleLeaveGame}
          onReturnToLobby={handleReturnToLobby}
        />
      </AuthWrapper>
    );
  }

  // Show lobby info if in a lobby but before game starts
  if ((gameId && playerId) && lobbyInfo) {
    const isHost = lobbyInfo.players[0]?.id === playerId;
    return (
      <AuthWrapper gameId={gameId} playerId={playerId}>
        <Head>
          <title>{process.env.NODE_ENV === 'development' ? 'FODINHA.CLUB LOCAL' : 'FODINHA.CLUB'}</title>
        </Head>

        <div className={styles.container}>
        <h2>{t('lobby', { id: gameId })}</h2>
        <div className={styles.section}>
          <h3>{t('players_count', { current: lobbyInfo.players.length, max: lobbyInfo.maxPlayers })}</h3>
          <ul style={{ listStyle: 'none', padding: 0 }}>
            {lobbyInfo.players.map((p) => {
              const offline = !!lobbyInfo.onlinePlayerIds && !lobbyInfo.onlinePlayerIds.includes(p.id);
              return (
                <li key={p.id} style={{
                  fontWeight: p.id === playerId ? 'bold' : 'normal',
                  opacity: offline ? 0.45 : 1,
                }}>
                  {p.name}{offline ? ` ⚠️ ${t('offline')}` : ''}
                </li>
              );
            })}
          </ul>
          <p className={styles.lobbyInfo}>{t('lives')}: <b>{lobbyInfo.lives}</b></p>
          <p className={styles.lobbyInfo}>{t('start_game_from')}: <b>{lobbyInfo.startFrom === 'max' ? t('max_cards') : t('one_card')}</b></p>
          <div className={styles.lobbyButtons}>
            <button className={styles.secondaryButton} onClick={handleLeaveGame}>{t('leave_lobby')}</button>
            {isHost && (
              <button className={styles.button} onClick={handleStartGame} disabled={lobbyInfo.players.length < 2}>
                {t('start_game')}
              </button>
            )}
          </div>
          {isHost && lobbyInfo.players.length < 2 && (
            <p style={{ color: 'red', marginTop: 8 }}>{t('min_players_required')}</p>
          )}
        </div>
      </div>
      </AuthWrapper>
    );
  }

  return (
    <AuthWrapper>
      <Head>
        <title>{process.env.NODE_ENV === 'development' ? 'FODINHA.CLUB LOCAL' : 'FODINHA.CLUB'}</title>
      </Head>
      {showUsernameSetup && (
        <UsernameSetup onUsernameSet={handleUsernameSet} />
      )}

      <div className={styles.container}>
      {error && (
        <div className={styles.error}>
          {error}
        </div>
      )}
      
      {/* Home Banner Image */}
      <div className={styles.section} style={{ padding: 0, backgroundColor: 'transparent' }}>
        <img 
          src="/home-banner.jpeg" 
          alt="Fodinha Game Banner" 
          style={{
            width: '100%',
            height: 'auto',
            borderRadius: '6px',
            display: 'block'
          }}
        />
      </div>
      
      <div className={styles.section}>
        <h2>{t('join_or_create')}</h2>
        <div className={styles.inputGroup}>
          <input
            type="text"
            placeholder={t('your_name')}
            value={playerName}
            onChange={(e) => setPlayerName(e.target.value)}
            className={styles.input}
          />
        </div>
        <div className={styles.livesSelection}>
          <h3>{t('select_lives')}</h3>
          <div className={styles.livesOptions}>
            <button 
              onClick={() => setLives(3)} 
              className={`${styles.livesButton} ${lives === 3 ? styles.selected : ''}`}
            >
              {t('lives_count', { count: 3 })}
            </button>
            <button 
              onClick={() => setLives(5)} 
              className={`${styles.livesButton} ${lives === 5 ? styles.selected : ''}`}
            >
              {t('lives_count', { count: 5 })}
            </button>
            <button 
              onClick={() => setLives(7)} 
              className={`${styles.livesButton} ${lives === 7 ? styles.selected : ''}`}
            >
              {t('lives_count', { count: 7 })}
            </button>
          </div>
        </div>

        <div className={styles.startFromSelection}>
          <h3>{t('start_game_from')}</h3>
          <div className={styles.startFromOptions}>
            <button 
              onClick={() => setStartFrom('one')} 
              className={`${styles.startFromButton} ${startFrom === 'one' ? styles.selected : ''}`}
            >
              {t('one_card_hand')}
            </button>
            <button 
              onClick={() => setStartFrom('max')} 
              className={`${styles.startFromButton} ${startFrom === 'max' ? styles.selected : ''}`}
            >
              {t('max_card_hand')}
            </button>
          </div>
        </div>

        <div className={styles.buttonsGroup}>
          <button
            onClick={createGame}
            className={styles.button}
            disabled={!playerName || creating}
          >
                            {creating ? `${t('create_new_lobby')}…` : t('create_new_lobby')}
          </button>
        </div>
        
        <div className={styles.joinSection}>
          <h3>{t('join_existing_lobby')}</h3>
          <div className={styles.inputGroup}>
            <input
              type="text"
              placeholder={t('game_id')}
              value={joinGameId}
              onChange={(e) => setJoinGameId(e.target.value)}
              className={styles.input}
            />
            <button
              onClick={() => joinGame(joinGameId)}
              className={styles.button}
              disabled={!joinGameId || !playerName || joining}
            >
                              {joining ? `${t('join_lobby')}…` : t('join_lobby')}
            </button>
          </div>
        </div>
      </div>
      {gameId && !playerId && (
        <div className={styles.section}>
          <h2>{t('game_created')}</h2>
          <p>{t('your_game_id', { id: gameId })}</p>
          <p>{t('share_id')}</p>
          <button
            onClick={() => joinGame(gameId)}
            className={styles.button}
            disabled={!playerName}
          >
            {t('join_your_game')}
          </button>
        </div>
      )}
      
      {/* Rules/Tutorial Section */}
      <div className={styles.section}>
        <h2>{t('how_to_play')}</h2>
        <div className={styles.rulesSection}>
          
          <h3>{t('game_overview')}</h3>
          <p>{t('game_overview_text')}</p>
          
          <h3>{t('game_setup')}</h3>
          <ul>
            <li><strong>{t('game_setup_players')}</strong></li>
            <li><strong>{t('game_setup_lives')}</strong></li>
            <li><strong>{t('game_setup_cards')}</strong></li>
          </ul>
          
          <div className={styles.cardHierarchy}>
            <h3>{t('card_hierarchy')}</h3>
            <div className={styles.hierarchyProgression}>
              <p><strong>{t('card_hierarchy_progression')}</strong></p>
              <p style={{ fontSize: '0.9rem', marginTop: '0.5rem' }} className={styles.hierarchyNote}>
                {t('card_hierarchy_note')}
              </p>
            </div>
          </div>
          
          <h3>{t('how_to_play_section')}</h3>
          <div style={{ marginLeft: '20px' }}>
            <h4>{t('betting_phase_rules')}</h4>
            <ul>
              <li>{t('betting_phase_text1')}</li>
              <li><strong>{t('betting_phase_text2')}</strong></li>
              <li>{t('betting_phase_text3')}</li>
            </ul>
            
            <h4>{t('playing_phase_rules')}</h4>
            <ul>
              <li>{t('playing_phase_text1')}</li>
              <li>{t('playing_phase_text2')}</li>
              <li>{t('playing_phase_text3')}</li>
              <li><strong>{t('playing_phase_text4')}</strong></li>
            </ul>
            
            <h4>{t('scoring_rules')}</h4>
            <ul>
              <li><strong>{t('scoring_text1')}</strong></li>
              <li><strong>{t('scoring_text2')}</strong></li>
            </ul>
          </div>
          
          <h3>{t('winning_elimination')}</h3>
          <ul>
            <li>{t('winning_text1')}</li>
            <li>{t('winning_text2')}</li>
            <li>{t('winning_text3')}</li>
          </ul>
          
          <h3>{t('strategy_tips')}</h3>
          <ul>
            <li><strong>{t('strategy_tip1')}</strong></li>
            <li><strong>{t('strategy_tip2')}</strong></li>
            <li><strong>{t('strategy_tip3')}</strong></li>
            <li><strong>{t('strategy_tip4')}</strong></li>
          </ul>
          
          <h3>{t('special_rules')}</h3>
          <ul>
            <li><strong>{t('special_rule1')}</strong></li>
            <li><strong>{t('special_rule2')}</strong></li>
            <li><strong>{t('special_rule3')}</strong></li>
          </ul>
          
          <div className={styles.importantNote}>
            <strong>{t('pro_tip')}</strong>
          </div>
          
        </div>
      </div>
    </div>
    </AuthWrapper>
  );
} 
function HomeWithClerk() {
  const { user, isLoaded } = useUser();
  return <HomeInner user={user} isLoaded={isLoaded} />;
}

export default function Home() {
  // Clerk optional (Phase 3): no keys -> guest-only, no Clerk hooks.
  if (!clerkEnabled) return <HomeInner user={null} isLoaded={true} />;
  return <HomeWithClerk />;
}
