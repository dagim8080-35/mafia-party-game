import React, { useState } from 'react';
import { Users, Smartphone, Globe, Shield, Skull, ArrowRight, Lock, RefreshCw } from 'lucide-react';
import { MIN_PLAYERS, MAX_PLAYERS, sanitizeText } from '@shared/gameEngine.js';

export default function HomeScreen({
  connected,
  accessCode = '',
  accessRequired = false,
  accessError = '',
  connectionError = '',
  onUpdateAccessCode = null,
  onRetryConnection = null,
  kickedMessage,
  onClearKicked,
  onStartLocal,
  onCreateRoom,
  onJoinRoom,
}) {
  const [name, setName] = useState('');
  const [roomCode, setRoomCode] = useState('');
  const [accessDraft, setAccessDraft] = useState(accessCode);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  function handleUnlockAccess(e) {
    e.preventDefault();
    setError('');
    const cleanAccess = sanitizeText(accessDraft, 64);
    if (!cleanAccess) {
      setError('Enter your private access code.');
      return;
    }
    onUpdateAccessCode?.(cleanAccess);
  }

  async function handleCreate(e) {
    e.preventDefault();
    onClearKicked?.();
    setError('');
    const cleanName = sanitizeText(name, 24);
    if (!cleanName) {
      setError('Enter your player name to create a room.');
      return;
    }
    setBusy(true);
    const res = await onCreateRoom({ name: cleanName });
    setBusy(false);
    if (!res.ok) setError(res.error || 'Could not create room.');
  }

  async function handleJoin(e) {
    e.preventDefault();
    onClearKicked?.();
    setError('');
    const cleanName = sanitizeText(name, 24);
    const cleanCode = sanitizeText(roomCode, 12).toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (!cleanName) {
      setError('Enter your player name to join.');
      return;
    }
    if (!cleanCode) {
      setError('Enter the private room code.');
      return;
    }
    setBusy(true);
    const res = await onJoinRoom({ code: cleanCode, name: cleanName });
    setBusy(false);
    if (!res.ok) setError(res.error || 'Could not join room.');
  }

  return (
    <div className="container stack-lg">
      <div className="hero hero-card">
        <img src="/images/mafia-hero.jpg" alt="" className="hero-bg" aria-hidden="true" />
        <div className="hero-scrim" aria-hidden="true" />
        <div className="hero-content">
          <div className="row" style={{ justifyContent: 'center', gap: 10 }}>
            <span className="badge badge-mafia">
              <Skull size={12} /> Mafia
            </span>
            <span className="badge badge-civilian">
              <Shield size={12} /> Civilian
            </span>
          </div>
          <h1>MAFIA</h1>
          <p>
            Classic social deduction. Outsmart the town under cover of night, or expose every
            Mafia member before they outnumber the Civilians.
          </p>
        </div>
      </div>

      {kickedMessage && (
        <div className="alert alert-error">{kickedMessage}</div>
      )}

      <div className="grid-2">
        {/* Live Multiplayer Mode */}
        <div className="card mode-card stack-md">
          <div className="row-between">
            <div className="row">
              <Globe size={22} color="var(--mafia-text)" />
              <h2 style={{ margin: 0, fontSize: '1.25rem' }}>Live Multiplayer</h2>
            </div>
            <div className="row" style={{ gap: 6 }}>
              <span className={`badge ${connected ? 'badge-green' : 'badge-dead'}`}>
                {connected ? 'Server Online' : accessRequired ? 'Locked' : 'Connecting...'}
              </span>
              {!connected && !accessRequired && onRetryConnection && (
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  style={{ minHeight: 28, padding: '3px 8px' }}
                  onClick={onRetryConnection}
                  title="Reconnect to live multiplayer server"
                >
                  <RefreshCw size={12} /> Retry
                </button>
              )}
            </div>
          </div>

          <p className="muted small" style={{ margin: 0 }}>
            Everyone plays on their own phone or computer. Create a room and share the private
            8-character room code, with private Mafia night chat and live town voting.
          </p>

          {(error || accessError || (!connected && connectionError)) && (
            <div className="alert alert-error">{error || accessError || connectionError}</div>
          )}

          {accessRequired && !connected && (
            <form onSubmit={handleUnlockAccess} className="card-subtle stack-sm">
              <label className="label" htmlFor="mp-access-code">
                <Lock size={13} style={{ verticalAlign: 'middle', marginRight: 6 }} />
                Private Access Code
              </label>
              <div className="row">
                <input
                  id="mp-access-code"
                  type="password"
                  className="input mono"
                  placeholder="Enter access code"
                  value={accessDraft}
                  onChange={(e) => setAccessDraft(e.target.value)}
                />
                <button type="submit" className="btn btn-primary btn-sm">
                  Unlock
                </button>
              </div>
            </form>
          )}

          <div className="stack-sm">
            <label className="label" htmlFor="mp-name">
              Your Display Name
            </label>
            <input
              id="mp-name"
              className="input"
              maxLength={24}
              placeholder="e.g. Elena"
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </div>

          <div className="divider" />

          <form onSubmit={handleCreate} className="stack-sm">
            <button
              type="submit"
              className="btn btn-primary btn-full"
              disabled={!connected || busy}
            >
              Create New Room
              <ArrowRight size={16} />
            </button>
          </form>

          <form onSubmit={handleJoin} className="row" style={{ alignItems: 'stretch' }}>
            <input
              className="input mono"
              maxLength={12}
              placeholder="ROOM CODE"
              value={roomCode}
              onChange={(e) => setRoomCode(e.target.value.toUpperCase())}
              style={{ maxWidth: 165, textAlign: 'center', letterSpacing: '0.12em', fontWeight: 700 }}
            />
            <button
              type="submit"
              className="btn btn-full"
              disabled={!connected || busy}
            >
              Join Room
            </button>
          </form>
        </div>

        {/* Local Pass-and-Play Mode */}
        <div className="card mode-card stack-md" style={{ justifyContent: 'space-between' }}>
          <div className="stack-md">
            <div className="row-between">
              <div className="row">
                <Smartphone size={22} color="var(--civilian-icon)" />
                <h2 style={{ margin: 0, fontSize: '1.25rem' }}>Local Pass &amp; Play</h2>
              </div>
              <span className="badge badge-civilian">1 Device</span>
            </div>

            <p className="muted small" style={{ margin: 0 }}>
              In the same room? Pass one phone or laptop around the table. Privacy curtains hide
              every role reveal and night turn—no separate moderator needed.
            </p>

            <div className="card-subtle stack-sm">
              <div className="row small">
                <Users size={15} color="var(--civilian-icon)" />
                <span>Supports {MIN_PLAYERS}–{MAX_PLAYERS} players offline</span>
              </div>
              <div className="row small muted">
                <span>• Masked night turns for every player so Civilians stay hidden</span>
              </div>
              <div className="row small muted">
                <span>• Choose Quick Group Vote or Secret Ballot voting</span>
              </div>
            </div>
          </div>

          <button
            type="button"
            className="btn btn-secondary btn-lg btn-full"
            onClick={onStartLocal}
          >
            Start Pass &amp; Play Setup
            <ArrowRight size={17} />
          </button>
        </div>
      </div>

      {/* Rules Summary */}
      <div className="card-subtle">
        <div className="row-wrap" style={{ justifyContent: 'space-between', gap: 16 }}>
          <div className="small">
            <strong style={{ color: 'var(--mafia-text)' }}>Mafia Goal:</strong> Eliminate Civilians at night
            and survive day votes until Mafia equal or outnumber Civilians.
          </div>
          <div className="small">
            <strong style={{ color: 'var(--civilian-text)' }}>Civilian Goal:</strong> Discuss, spot tells, and
            vote out every Mafia member.
          </div>
        </div>
      </div>
    </div>
  );
}
