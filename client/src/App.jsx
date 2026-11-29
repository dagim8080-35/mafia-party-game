import React, { useEffect, useState } from 'react';
import { Monitor, Music, Smartphone, Volume2, VolumeX } from 'lucide-react';
import { useSocket } from './hooks/useSocket.js';
import {
  initAudioUnlock,
  isMusicEnabled,
  isSoundMuted,
  playVoteCue,
  setMusicEnabled,
  setMusicMood,
  setSoundMuted,
  stopBackgroundMusic,
} from './utils/sound.js';
import HomeScreen from './components/HomeScreen.jsx';
import PassAndPlayGame from './components/PassAndPlayGame.jsx';
import MultiplayerGame from './components/MultiplayerGame.jsx';

export default function App() {
  const {
    connected,
    embedded,
    accessCode,
    accessRequired,
    accessError,
    updateAccessCode,
    roomState,
    kickedMessage,
    clearKickedMessage,
    createRoom,
    joinRoom,
    leaveRoom,
    emitAck,
  } = useSocket();

  const isMobileClient = (() => {
    try {
      return /^\/m(\/|$)/i.test(window.location.pathname);
    } catch {
      return false;
    }
  })();

  const [mode, setMode] = useState('home'); // 'home' | 'local'
  const [phaseTheme, setPhaseTheme] = useState('default');
  const [muted, setMuted] = useState(() => isSoundMuted());
  const [musicOn, setMusicOn] = useState(() => isMusicEnabled());

  useEffect(() => {
    initAudioUnlock();
    return () => stopBackgroundMusic();
  }, []);

  function toggleSound() {
    const next = !muted;
    setMuted(next);
    setSoundMuted(next);
    if (!next) {
      playVoteCue();
    }
  }

  function toggleMusic() {
    const next = !musicOn;
    setMusicOn(next);
    if (next && muted) {
      setMuted(false);
      setSoundMuted(false);
    }
    setMusicEnabled(next);
  }

  useEffect(() => {
    document.body.classList.remove('theme-night', 'theme-day');
    if (phaseTheme === 'night') document.body.classList.add('theme-night');
    if (phaseTheme === 'day') document.body.classList.add('theme-day');
    setMusicMood(phaseTheme);
  }, [phaseTheme]);

  useEffect(() => {
    if (!roomState && mode !== 'local') {
      setPhaseTheme('default');
    }
  }, [roomState, mode]);

  async function handleGoHome() {
    if (roomState) {
      await leaveRoom();
    }
    setMode('home');
    setPhaseTheme('default');
  }

  return (
    <div className={`app-shell ${isMobileClient ? 'mobile-client' : ''}`}>
      <header className="topbar">
        <div className="brand" onClick={handleGoHome} role="button" tabIndex={0}>
          <div className="brand-mark">
            <img src="/images/mafia-icon.png" alt="Mafia emblem" className="brand-logo-img" />
          </div>
          <span className="brand-title">MAFIA</span>
        </div>

        <div className="row topbar-actions">
          {!embedded && (
            <a
              href={`${isMobileClient ? '/' : '/M'}${window.location.search || ''}`}
              className="btn btn-ghost btn-sm topbar-icon-btn"
              title={isMobileClient ? 'Switch to Desktop view' : 'Switch to Mobile (/M) view'}
              aria-label={isMobileClient ? 'Switch to Desktop view' : 'Switch to Mobile view'}
              style={{ textDecoration: 'none' }}
            >
              {isMobileClient ? <Monitor size={15} /> : <Smartphone size={15} />}
            </a>
          )}
          <button
            type="button"
            className={`btn btn-sm topbar-icon-btn ${musicOn && !muted ? 'btn-secondary' : 'btn-ghost'}`}
            onClick={toggleMusic}
            aria-label={musicOn && !muted ? 'Turn background music off' : 'Turn background music on'}
            title={musicOn && !muted ? 'Music On' : 'Music Off'}
          >
            <Music size={15} />
          </button>
          <button
            type="button"
            className="btn btn-ghost btn-sm topbar-icon-btn"
            onClick={toggleSound}
            aria-label={muted ? 'Unmute game sounds' : 'Mute game sounds'}
            title={muted ? 'Unmute sounds' : 'Mute sounds'}
          >
            {muted ? <VolumeX size={16} /> : <Volume2 size={16} />}
          </button>
          {roomState ? (
            <span className="badge badge-green">Room · {roomState.code}</span>
          ) : mode === 'local' ? (
            <span className="badge badge-civilian">Pass &amp; Play</span>
          ) : (
            <span className="badge">Classic</span>
          )}
        </div>
      </header>

      {roomState ? (
        <MultiplayerGame
          room={roomState}
          emitAck={emitAck}
          onLeave={handleGoHome}
          onPhaseTheme={setPhaseTheme}
        />
      ) : mode === 'local' ? (
        <PassAndPlayGame
          onExit={() => {
            setMode('home');
            setPhaseTheme('default');
          }}
          onPhaseTheme={setPhaseTheme}
        />
      ) : (
        <HomeScreen
          connected={connected}
          accessCode={accessCode}
          accessRequired={accessRequired}
          accessError={accessError}
          onUpdateAccessCode={updateAccessCode}
          kickedMessage={kickedMessage}
          onClearKicked={clearKickedMessage}
          onStartLocal={() => setMode('local')}
          onCreateRoom={createRoom}
          onJoinRoom={joinRoom}
        />
      )}
    </div>
  );
}
