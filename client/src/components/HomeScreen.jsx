import React, { useEffect, useRef, useState } from 'react';
import {
  Users,
  Smartphone,
  Globe,
  Shield,
  Skull,
  ArrowRight,
  Lock,
  RefreshCw,
  Wifi,
  QrCode,
  Search,
  Radio,
} from 'lucide-react';
import { MIN_PLAYERS, MAX_PLAYERS, sanitizeText } from '@shared/gameEngine.js';

export default function HomeScreen({
  connected,
  accessCode = '',
  accessRequired = false,
  accessError = '',
  connectionError = '',
  onUpdateAccessCode = null,
  onRetryConnection = null,
  isBrowserHotspot = false,
  isHotspotMode = false,
  hotspotSupported = false,
  hotspotInfo = null,
  hotspotGames = [],
  hotspotScanning = false,
  initialRoomCode = '',
  onDiscoverHotspotGames = null,
  onScanHotspotQr = null,
  onHostHotspot = null,
  onJoinHotspot = null,
  kickedMessage,
  onClearKicked,
  onStartLocal,
  onCreateRoom,
  onJoinRoom,
}) {
  const [name, setName] = useState('');
  const [roomCode, setRoomCode] = useState(() => initialRoomCode || '');
  const [hotspotTarget, setHotspotTarget] = useState('');
  const [hotspotError, setHotspotError] = useState('');
  const [qrNotice, setQrNotice] = useState('');
  const [hotspotBusy, setHotspotBusy] = useState(false);
  const [accessDraft, setAccessDraft] = useState(accessCode);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const hsNameInputRef = useRef(null);

  useEffect(() => {
    if (!roomCode && (initialRoomCode || hotspotInfo?.roomCode)) {
      setRoomCode(initialRoomCode || hotspotInfo?.roomCode || '');
    }
  }, [initialRoomCode, hotspotInfo?.roomCode, roomCode]);

  async function handleHostHotspotClick(e) {
    e.preventDefault();
    onClearKicked?.();
    setHotspotError('');
    const cleanName = sanitizeText(name, 24);
    if (!cleanName) {
      setHotspotError('Enter your display name first to host a hotspot game.');
      return;
    }
    setHotspotBusy(true);
    const res = await onHostHotspot?.({ name: cleanName });
    setHotspotBusy(false);
    if (res && !res.ok) {
      setHotspotError(res.error || 'Could not start hotspot game.');
    }
  }

  async function handleJoinHotspotTarget(e, gameOverride = null) {
    e?.preventDefault?.();
    onClearKicked?.();
    setHotspotError('');
    const cleanName = sanitizeText(name, 24);
    if (!cleanName) {
      setHotspotError('Enter your display name first to join.');
      hsNameInputRef.current?.focus();
      return;
    }
    setQrNotice('');
    setHotspotBusy(true);
    const res = gameOverride
      ? await onJoinHotspot?.({
          hostIp: gameOverride.hostIp,
          port: gameOverride.port,
          code: gameOverride.roomCode,
          name: cleanName,
        })
      : await onJoinHotspot?.({
          target: hotspotTarget,
          code: roomCode,
          name: cleanName,
        });
    setHotspotBusy(false);
    if (res && !res.ok) {
      setHotspotError(res.error || 'Could not join hotspot match.');
    }
  }

  async function handleScanQrClick() {
    onClearKicked?.();
    setHotspotError('');
    setQrNotice('');
    const scanRes = await onScanHotspotQr?.();
    if (!scanRes?.ok || !scanRes?.text) {
      if (scanRes?.error) setHotspotError(scanRes.error);
      return;
    }
    setHotspotTarget(scanRes.text);
    const cleanName = sanitizeText(name, 24);
    if (cleanName) {
      setHotspotBusy(true);
      const joinRes = await onJoinHotspot?.({
        target: scanRes.text,
        name: cleanName,
      });
      setHotspotBusy(false);
      if (joinRes && !joinRes.ok) {
        setHotspotError(joinRes.error || 'Scanned QR, but could not join host.');
      }
    } else {
      setQrNotice('QR scanned! Type your Display Name below and tap Join Hotspot Match.');
      setTimeout(() => hsNameInputRef.current?.focus(), 60);
    }
  }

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
        {/* Live Multiplayer Mode (or Hotspot Room when loaded directly in an external browser) */}
        <div className="card mode-card stack-md">
          <div className="row-between">
            <div className="row">
              {isBrowserHotspot ? (
                <Wifi size={22} color="var(--green)" />
              ) : (
                <Globe size={22} color="var(--mafia-text)" />
              )}
              <h2 style={{ margin: 0, fontSize: '1.25rem' }}>
                {isBrowserHotspot ? 'Hotspot Room' : 'Live Multiplayer'}
              </h2>
            </div>
            <div className="row" style={{ gap: 6 }}>
              <span className={`badge ${connected ? 'badge-green' : 'badge-dead'}`}>
                {isBrowserHotspot
                  ? connected
                    ? 'Hotspot Linked'
                    : 'Connecting Host...'
                  : connected
                  ? 'Server Online'
                  : accessRequired
                  ? 'Locked'
                  : 'Connecting...'}
              </span>
              {!connected && !accessRequired && onRetryConnection && !isBrowserHotspot && (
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
            {isBrowserHotspot
              ? 'Connected directly to a local Hotspot Host—no mobile data or internet needed. Enter your name below to join the room.'
              : 'Everyone plays on their own phone or computer. Create a room and share the private 8-character room code, with private Mafia night chat and live town voting.'}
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

      {/* Offline Personal Hotspot Multi-Device Mode */}
      {!isBrowserHotspot && (
        <div className="card mode-card stack-md">
          <div className="row-between">
            <div className="row">
              <Wifi size={22} color="var(--gold)" />
              <h2 style={{ margin: 0, fontSize: '1.25rem' }}>Hotspot Offline Multiplayer</h2>
            </div>
            <span className="badge badge-gold">No Internet Needed</span>
          </div>

          {hotspotSupported ? (
            <>
              <p className="muted small" style={{ margin: 0 }}>
                Play across multiple phones over a Personal Hotspot without mobile data or internet
                Wi-Fi. One phone hosts and plays too; friends join via Nearby scan, QR code, or
                Hotspot Group Code—even in a phone browser.
              </p>

              {hotspotError && <div className="alert alert-error">{hotspotError}</div>}
              {qrNotice && (
                <div className="alert" style={{ borderColor: 'var(--green)', color: 'var(--green)' }}>
                  {qrNotice}
                </div>
              )}

              <div className="stack-sm">
                <label className="label" htmlFor="hs-name">
                  Your Display Name
                </label>
                <input
                  ref={hsNameInputRef}
                  id="hs-name"
                  className="input"
                  maxLength={24}
                  placeholder="e.g. Elena"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && hotspotTarget.trim()) {
                      handleJoinHotspotTarget(e);
                    }
                  }}
                />
              </div>

              <div className="grid-2" style={{ gap: 14 }}>
                <div className="card-subtle stack-sm">
                  <div className="row" style={{ gap: 8 }}>
                    <Radio size={16} color="var(--gold)" />
                    <strong>1. Host on This Phone</strong>
                  </div>
                  <p className="muted small" style={{ margin: 0 }}>
                    Turn on your Android Personal Hotspot (mobile data can be off), then start the
                    local game server and join as a player.
                  </p>
                  <button
                    type="button"
                    className="btn btn-primary btn-full"
                    disabled={hotspotBusy}
                    onClick={handleHostHotspotClick}
                  >
                    {hotspotBusy ? 'Starting Hotspot Server...' : 'Host Hotspot Match'}
                    <ArrowRight size={16} />
                  </button>
                </div>

                <div className="card-subtle stack-sm">
                  <div className="row-between">
                    <div className="row" style={{ gap: 8 }}>
                      <Search size={16} color="var(--civilian-icon)" />
                      <strong>2. Join Host&apos;s Hotspot</strong>
                    </div>
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      disabled={hotspotScanning || hotspotBusy}
                      onClick={() => onDiscoverHotspotGames?.()}
                    >
                      <RefreshCw size={13} />
                      {hotspotScanning ? 'Scanning...' : 'Find Nearby'}
                    </button>
                  </div>

                  {hotspotGames.length > 0 && (
                    <div className="stack-sm">
                      {hotspotGames.map((g) => (
                        <button
                          key={`${g.hostIp}:${g.port}`}
                          type="button"
                          className="btn btn-secondary btn-sm btn-full"
                          disabled={hotspotBusy}
                          onClick={() => handleJoinHotspotTarget(null, g)}
                          style={{ justifyContent: 'space-between' }}
                        >
                          <span>
                            {g.hostName}&apos;s Game ({g.playerCount}/{g.maxPlayers})
                          </span>
                          <span className="mono">{g.hotspotCode}</span>
                        </button>
                      ))}
                    </div>
                  )}

                  <form onSubmit={handleJoinHotspotTarget} className="stack-sm">
                    <div className="row" style={{ gap: 8 }}>
                      <input
                        className="input mono"
                        placeholder="Group Code (H...) or IP"
                        value={hotspotTarget}
                        onChange={(e) => setHotspotTarget(e.target.value)}
                      />
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        onClick={handleScanQrClick}
                        disabled={hotspotBusy}
                        title="Scan Host QR Code"
                      >
                        <QrCode size={16} />
                      </button>
                    </div>
                    <button
                      type="submit"
                      className="btn btn-full"
                      disabled={hotspotBusy || !hotspotTarget.trim()}
                    >
                      Join Hotspot Match
                    </button>
                  </form>
                </div>
              </div>
            </>
          ) : (
            <p className="muted small" style={{ margin: 0 }}>
              Want everyone on their own phone with zero mobile data or internet Wi-Fi? Turn on one
              Android phone&apos;s Personal Hotspot, open the <strong>Mafia Android app</strong> to
              Host, and let everyone else join inside the app or scan the Host&apos;s QR code with
              any phone camera.
            </p>
          )}
        </div>
      )}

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
