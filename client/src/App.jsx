import React, { useEffect, useRef, useState } from 'react';
import { ArrowUp, Monitor, Moon, Music, Smartphone, Sun, Volume2, VolumeX } from 'lucide-react';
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
    connectionError,
    updateAccessCode,
    retryConnection,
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

  const appShellRef = useRef(null);
  const [mode, setMode] = useState('home'); // 'home' | 'local'
  const [phaseTheme, setPhaseTheme] = useState('default');
  const [showBackToTop, setShowBackToTop] = useState(false);
  const [theme, setTheme] = useState(() => {
    try {
      return localStorage.getItem('mafia_theme') === 'light' ? 'light' : 'dark';
    } catch {
      return 'dark';
    }
  });
  const [muted, setMuted] = useState(() => isSoundMuted());
  const [musicOn, setMusicOn] = useState(() => isMusicEnabled());

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
    try {
      localStorage.setItem('mafia_theme', theme);
    } catch {
      // ignore storage errors
    }
    const metaTheme = document.querySelector('meta[name="theme-color"]');
    if (metaTheme) {
      metaTheme.setAttribute('content', theme === 'light' ? '#f4f1ea' : '#09090d');
    }
    const favicon = document.querySelector('link[rel="icon"]');
    if (favicon) {
      favicon.setAttribute(
        'href',
        theme === 'light' ? '/images/mafia-icon-light.png' : '/images/mafia-icon.png'
      );
    }
  }, [theme]);

  function toggleTheme() {
    setTheme((prev) => (prev === 'light' ? 'dark' : 'light'));
  }

  useEffect(() => {
    initAudioUnlock();
    return () => stopBackgroundMusic();
  }, []);

  useEffect(() => {
    const shell = appShellRef.current;
    const onScroll = () => {
      const top = Math.max(
        window.scrollY || 0,
        document.documentElement?.scrollTop || 0,
        shell?.scrollTop || 0
      );
      setShowBackToTop(top > 220);
    };
    onScroll();
    window.addEventListener('scroll', onScroll, { passive: true });
    shell?.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      window.removeEventListener('scroll', onScroll);
      shell?.removeEventListener('scroll', onScroll);
    };
  }, []);

  function scrollToTop() {
    window.scrollTo({ top: 0, behavior: 'smooth' });
    appShellRef.current?.scrollTo({ top: 0, behavior: 'smooth' });
  }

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
    <div ref={appShellRef} className={`app-shell ${isMobileClient ? 'mobile-client' : ''}`}>
      <header className="topbar">
        <div className="brand" onClick={handleGoHome} role="button" tabIndex={0}>
          <div className="brand-mark">
            <img
              src={theme === 'light' ? '/images/mafia-icon-light.png' : '/images/mafia-icon.png'}
              alt="Mafia emblem"
              className="brand-logo-img"
            />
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
            className="btn btn-ghost btn-sm topbar-icon-btn"
            onClick={toggleTheme}
            aria-label={theme === 'light' ? 'Switch to dark theme' : 'Switch to light theme'}
            title={theme === 'light' ? 'Dark theme' : 'Light theme'}
          >
            {theme === 'light' ? <Moon size={15} /> : <Sun size={15} />}
          </button>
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
          connectionError={connectionError}
          onUpdateAccessCode={updateAccessCode}
          onRetryConnection={retryConnection}
          kickedMessage={kickedMessage}
          onClearKicked={clearKickedMessage}
          onStartLocal={() => setMode('local')}
          onCreateRoom={createRoom}
          onJoinRoom={joinRoom}
        />
      )}

      {showBackToTop && (
        <button
          type="button"
          className="back-to-top-btn"
          onClick={scrollToTop}
          aria-label="Back to top"
          title="Back to top"
        >
          <ArrowUp size={18} />
        </button>
      )}
    </div>
  );
}
