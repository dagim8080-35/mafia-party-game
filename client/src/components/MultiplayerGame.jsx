import React, { useEffect, useMemo, useRef, useState } from 'react';
import QRCode from 'qrcode';
import {
  Copy,
  Check,
  Crown,
  Moon,
  Sun,
  Vote,
  Trophy,
  Send,
  LogOut,
  Eye,
  EyeOff,
  Clock,
  SkipForward,
  UserX,
  Skull,
  Shield,
  Wifi,
} from 'lucide-react';
import {
  ROLES,
  PHASES,
  MIN_PLAYERS,
  MAX_PLAYERS,
  getMaxMafiaCount,
  getRecommendedMafiaCount,
  sanitizeText,
} from '@shared/gameEngine.js';
import RoleCard from './RoleCard.jsx';
import PlayerRoster from './PlayerRoster.jsx';
import { playDawnCue, playNightCue, playVictoryCue, playVoteCue } from '../utils/sound.js';

function formatRemaining(phaseEndsAt, now) {
  if (!phaseEndsAt) return null;
  const sec = Math.max(0, Math.ceil((phaseEndsAt - now) / 1000));
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return { sec, label: `${m}:${String(s).padStart(2, '0')}` };
}

export default function MultiplayerGame({
  room,
  emitAck,
  onLeave,
  onPhaseTheme,
  hotspotInfo = null,
  isHotspotMode = false,
}) {
  const [copied, setCopied] = useState(false);
  const [hotspotCopied, setHotspotCopied] = useState(false);
  const [qrDataUrl, setQrDataUrl] = useState('');
  const [error, setError] = useState('');
  const [now, setNow] = useState(Date.now());
  const [roleRevealed, setRoleRevealed] = useState(false);
  const [peekRole, setPeekRole] = useState(false);
  const [chatTab, setChatTab] = useState('public');
  const [chatInput, setChatInput] = useState('');

  const chatBottomRef = useRef(null);

  const hotspotInviteUrl = useMemo(() => {
    const base = hotspotInfo?.joinUrl;
    if (!base) return '';
    try {
      const parsed = new URL(base);
      if (room?.code) parsed.searchParams.set('room', room.code);
      return parsed.toString();
    } catch {
      return base;
    }
  }, [hotspotInfo?.joinUrl, room?.code]);

  useEffect(() => {
    let active = true;
    if (!hotspotInviteUrl || room.phase !== PHASES.LOBBY) {
      setQrDataUrl('');
      return undefined;
    }
    QRCode.toDataURL(hotspotInviteUrl, {
      width: 176,
      margin: 1,
      errorCorrectionLevel: 'M',
    })
      .then((url) => {
        if (active) setQrDataUrl(url);
      })
      .catch(() => {
        if (active) setQrDataUrl('');
      });
    return () => {
      active = false;
    };
  }, [hotspotInviteUrl, room.phase]);

  const me = useMemo(
    () => room.players.find((p) => p.id === room.myPlayerId) || null,
    [room.players, room.myPlayerId]
  );
  const isHost = room.hostId === room.myPlayerId;
  const isMafia = room.myRole === ROLES.MAFIA;

  const prevPhaseRef = useRef(room.phase);
  useEffect(() => {
    if (room.phase === PHASES.NIGHT) {
      onPhaseTheme?.('night');
    } else if (
      room.phase === PHASES.DAWN ||
      room.phase === PHASES.DAY_DISCUSSION ||
      room.phase === PHASES.DAY_VOTING ||
      room.phase === PHASES.DAY_RESULT
    ) {
      onPhaseTheme?.('day');
    } else {
      onPhaseTheme?.('default');
    }

    if (prevPhaseRef.current !== room.phase) {
      prevPhaseRef.current = room.phase;
      if (room.phase === PHASES.NIGHT) playNightCue();
      else if (room.phase === PHASES.DAWN) playDawnCue();
      else if (room.phase === PHASES.DAY_VOTING) playVoteCue();
      else if (room.phase === PHASES.GAME_OVER) {
        playVictoryCue(room.winnerInfo?.winner === ROLES.MAFIA);
      }
    }
  }, [room.phase, room.winnerInfo, onPhaseTheme]);

  useEffect(() => {
    if (!room.phaseEndsAt) return undefined;
    const id = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(id);
  }, [room.phaseEndsAt]);

  useEffect(() => {
    if (room.phase === PHASES.ROLE_REVEAL) {
      setRoleRevealed(false);
      setPeekRole(false);
    }
  }, [room.phase]);

  useEffect(() => {
    chatBottomRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [room.publicMessages.length, room.mafiaMessages.length, chatTab]);

  const timer = formatRemaining(room.phaseEndsAt, now);

  const mafiaTeammates = useMemo(
    () => room.players.filter((p) => p.role === ROLES.MAFIA && p.id !== room.myPlayerId),
    [room.players, room.myPlayerId]
  );

  // Compute day vote counts & votersByTarget when dayVotes are visible
  const { voteCounts, votersByTarget, skipVoters } = useMemo(() => {
    const counts = {};
    const byTarget = {};
    const skips = [];
    for (const [voterId, targetId] of Object.entries(room.dayVotes || {})) {
      const voterName = room.players.find((p) => p.id === voterId)?.name || 'Unknown';
      if (targetId === 'skip') {
        skips.push(voterName);
      } else {
        counts[targetId] = (counts[targetId] || 0) + 1;
        byTarget[targetId] = [...(byTarget[targetId] || []), voterName];
      }
    }
    if (
      room.phase === PHASES.DAY_RESULT &&
      room.settings.anonymousVotes &&
      room.lastEvent?.type === 'day' &&
      room.lastEvent?.voteCounts
    ) {
      for (const [targetId, count] of Object.entries(room.lastEvent.voteCounts)) {
        if (targetId !== 'skip') counts[targetId] = count;
      }
    }
    return { voteCounts: counts, votersByTarget: byTarget, skipVoters: skips };
  }, [room.dayVotes, room.players, room.phase, room.settings.anonymousVotes, room.lastEvent]);

  const nightVoteSummary = useMemo(() => {
    const byTarget = {};
    for (const [voterId, targetId] of Object.entries(room.nightVotes || {})) {
      const voterName = room.players.find((p) => p.id === voterId)?.name || 'Mafia';
      byTarget[targetId] = [...(byTarget[targetId] || []), voterName];
    }
    return byTarget;
  }, [room.nightVotes, room.players]);

  async function runAction(event, payload = {}) {
    setError('');
    const res = await emitAck(event, payload);
    if (!res.ok && res.error) {
      setError(res.error);
    }
    return res;
  }

  function copyInviteLink() {
    navigator.clipboard?.writeText(room.code).catch(() => {});
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  }

  function copyHotspotCode() {
    const val = hotspotInfo?.hotspotCode || hotspotInviteUrl || room.code;
    navigator.clipboard?.writeText(val).catch(() => {});
    setHotspotCopied(true);
    setTimeout(() => setHotspotCopied(false), 1800);
  }

  async function sendChat(e) {
    e.preventDefault();
    const text = sanitizeText(chatInput, 280);
    if (!text) return;
    const res = await runAction('chat:send', { channel: chatTab, text });
    if (res.ok) setChatInput('');
  }

  const maxMafia = getMaxMafiaCount(Math.max(MIN_PLAYERS, room.players.length));
  const livingCount = room.players.filter((p) => p.alive).length;

  const canSendPublic =
    room.phase === PHASES.LOBBY ||
    room.phase === PHASES.GAME_OVER ||
    Boolean(me?.alive);

  const canSendMafia = isMafia && Boolean(me?.alive) && room.phase !== PHASES.LOBBY && room.phase !== PHASES.GAME_OVER;

  const activeMessages = chatTab === 'mafia' ? room.mafiaMessages : room.publicMessages;

  return (
    <div className="container stack-md">
      {/* Phase & Room Header */}
      <div
        className={`phase-banner ${
          room.phase === PHASES.NIGHT
            ? 'night'
            : room.phase === PHASES.DAWN ||
              room.phase === PHASES.DAY_DISCUSSION ||
              room.phase === PHASES.DAY_VOTING ||
              room.phase === PHASES.DAY_RESULT
            ? 'day'
            : ''
        }`}
      >
        <div className="row-wrap">
          <div className="row">
            <span className="muted small">ROOM</span>
            <span className="mono" style={{ fontSize: '1.15rem', fontWeight: 700, letterSpacing: '0.14em' }}>
              {room.code}
            </span>
            <button type="button" className="btn btn-sm" onClick={copyInviteLink}>
              {copied ? <Check size={14} color="var(--green)" /> : <Copy size={14} />}
              {copied ? 'Copied Code' : 'Copy Code'}
            </button>
          </div>

          {room.round > 0 && <span className="badge badge-gold">Round {room.round}</span>}
          {room.phase !== PHASES.LOBBY && (
            <span className="badge">{livingCount} Alive</span>
          )}
          {me && !me.alive && <span className="badge badge-dead">Spectating (Eliminated)</span>}
        </div>

        <div className="row">
          {timer && (
            <span className={`timer-pill ${timer.sec <= 15 ? 'urgent' : ''}`}>
              <Clock size={14} style={{ verticalAlign: 'middle', marginRight: 6 }} />
              {timer.label}
            </span>
          )}
          <button type="button" className="btn btn-ghost btn-sm" onClick={onLeave}>
            <LogOut size={15} /> Leave
          </button>
        </div>
      </div>

      {error && <div className="alert alert-error">{error}</div>}

      <div className="game-layout">
        {/* LEFT STAGE */}
        <div className="stack-md">
          {room.phase === PHASES.LOBBY && (
            <div className="card stack-md">
              <div className="row-between">
                <h2 style={{ margin: 0 }}>Lobby ({room.players.length}/{MAX_PLAYERS})</h2>
                <div className="row" style={{ gap: 6 }}>
                  {isHotspotMode && (
                    <span className="badge badge-green">
                      <Wifi size={12} /> Offline Hotspot
                    </span>
                  )}
                  {isHost && <span className="badge badge-gold"><Crown size={12} /> You are Host</span>}
                </div>
              </div>

              {(hotspotInviteUrl || hotspotInfo?.hotspotCode) && (
                <div className="card-subtle row-wrap" style={{ gap: 16, alignItems: 'center' }}>
                  {qrDataUrl && (
                    <div
                      style={{
                        background: '#ffffff',
                        padding: 8,
                        borderRadius: 10,
                        lineHeight: 0,
                        flexShrink: 0,
                      }}
                    >
                      <img
                        src={qrDataUrl}
                        alt="Hotspot QR Code"
                        width={148}
                        height={148}
                        style={{ display: 'block' }}
                      />
                    </div>
                  )}
                  <div className="stack-sm" style={{ flex: 1, minWidth: 200 }}>
                    <div className="row" style={{ gap: 8 }}>
                      <Wifi size={15} color="var(--green)" />
                      <strong>Invite Friends on Your Hotspot (Offline)</strong>
                    </div>
                    {hotspotInfo?.hotspotCode && (
                      <div className="row-wrap" style={{ gap: 8, alignItems: 'center' }}>
                        <span className="muted small">Group Code:</span>
                        <span className="mono badge badge-gold" style={{ fontSize: '0.9rem' }}>
                          {hotspotInfo.hotspotCode}
                        </span>
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm"
                          onClick={copyHotspotCode}
                        >
                          {hotspotCopied ? <Check size={13} color="var(--green)" /> : <Copy size={13} />}
                          {hotspotCopied ? 'Copied' : 'Copy'}
                        </button>
                      </div>
                    )}
                    {hotspotInviteUrl && (
                      <div className="muted small mono" style={{ wordBreak: 'break-all' }}>
                        {hotspotInviteUrl}
                      </div>
                    )}
                    <p className="muted small" style={{ margin: 0 }}>
                      Friends connected to this hotspot can open Mafia -&gt; Find Nearby / Scan QR, or
                      scan this QR with their phone Camera to play in Safari/Chrome.
                    </p>
                  </div>
                </div>
              )}

              <PlayerRoster
                players={room.players}
                hostId={room.hostId}
                myPlayerId={room.myPlayerId}
                showConnection
              />

              {isHost && room.players.length > 1 && (
                <div className="row-wrap">
                  {room.players
                    .filter((p) => p.id !== room.myPlayerId)
                    .map((p) => (
                      <button
                        key={p.id}
                        type="button"
                        className="btn btn-ghost btn-sm"
                        onClick={() => runAction('room:kick', { targetId: p.id })}
                      >
                        <UserX size={13} /> Kick {p.name}
                      </button>
                    ))}
                </div>
              )}

              <div className="divider" />

              {/* Settings */}
              <div className="grid-2">
                <div>
                  <label className="label">
                    Mafia Count (Recommended: {getRecommendedMafiaCount(room.players.length)})
                  </label>
                  <select
                    className="select"
                    disabled={!isHost}
                    value={Math.min(maxMafia, room.settings.mafiaCount)}
                    onChange={(e) =>
                      runAction('room:updateSettings', { mafiaCount: Number(e.target.value) })
                    }
                  >
                    {Array.from({ length: maxMafia }, (_, i) => i + 1).map((n) => (
                      <option key={n} value={n}>
                        {n} Mafia
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="label">Night Timer</label>
                  <select
                    className="select"
                    disabled={!isHost}
                    value={room.settings.nightSeconds}
                    onChange={(e) =>
                      runAction('room:updateSettings', { nightSeconds: Number(e.target.value) })
                    }
                  >
                    <option value={0}>No limit</option>
                    <option value={30}>30 sec</option>
                    <option value={45}>45 sec</option>
                    <option value={60}>60 sec</option>
                  </select>
                </div>

                <div>
                  <label className="label">Day Discussion Timer</label>
                  <select
                    className="select"
                    disabled={!isHost}
                    value={room.settings.discussionSeconds}
                    onChange={(e) =>
                      runAction('room:updateSettings', { discussionSeconds: Number(e.target.value) })
                    }
                  >
                    <option value={0}>No limit</option>
                    <option value={60}>60 sec</option>
                    <option value={90}>90 sec</option>
                    <option value={120}>2 min</option>
                    <option value={180}>3 min</option>
                  </select>
                </div>

                <div>
                  <label className="label">Day Voting Timer</label>
                  <select
                    className="select"
                    disabled={!isHost}
                    value={room.settings.votingSeconds}
                    onChange={(e) =>
                      runAction('room:updateSettings', { votingSeconds: Number(e.target.value) })
                    }
                  >
                    <option value={0}>No limit</option>
                    <option value={45}>45 sec</option>
                    <option value={60}>60 sec</option>
                    <option value={90}>90 sec</option>
                  </select>
                </div>

                <div>
                  <label className="label">Voting Visibility</label>
                  <select
                    className="select"
                    disabled={!isHost}
                    value={room.settings.anonymousVotes ? 'anon' : 'public'}
                    onChange={(e) =>
                      runAction('room:updateSettings', { anonymousVotes: e.target.value === 'anon' })
                    }
                  >
                    <option value="public">Public Votes (Show who voted who)</option>
                    <option value="anon">Anonymous Ballots</option>
                  </select>
                </div>

                <div>
                  <label className="label">Reveal Role on Death</label>
                  <select
                    className="select"
                    disabled={!isHost}
                    value={room.settings.revealRoleOnDeath ? 'yes' : 'no'}
                    onChange={(e) =>
                      runAction('room:updateSettings', { revealRoleOnDeath: e.target.value === 'yes' })
                    }
                  >
                    <option value="yes">Yes (Standard)</option>
                    <option value="no">No (Hidden until end)</option>
                  </select>
                </div>
              </div>

              {isHost ? (
                <button
                  type="button"
                  className="btn btn-primary btn-lg btn-full"
                  disabled={room.players.length < MIN_PLAYERS}
                  onClick={() => runAction('game:start')}
                >
                  {room.players.length < MIN_PLAYERS
                    ? `Need ${MIN_PLAYERS - room.players.length} more player(s) to start`
                    : 'Assign Roles & Start Game'}
                </button>
              ) : (
                <div className="alert alert-info center">
                  Waiting for host to configure settings and start the game...
                </div>
              )}
            </div>
          )}

          {room.phase === PHASES.ROLE_REVEAL && (
            <div className="card stack-md center">
              <h2 style={{ margin: 0 }}>Check Your Secret Role</h2>
              <p className="muted small" style={{ margin: 0 }}>
                Tap your dossier to view your role, then mark ready.
              </p>

              <RoleCard
                role={room.myRole}
                revealed={roleRevealed}
                onToggleReveal={() => setRoleRevealed((v) => !v)}
                teammates={mafiaTeammates}
              />

              <PlayerRoster players={room.players} hostId={room.hostId} myPlayerId={room.myPlayerId} showReady />

              <div className="row" style={{ justifyContent: 'center', flexWrap: 'wrap' }}>
                <button
                  type="button"
                  className="btn btn-primary btn-lg"
                  disabled={me?.readyNext}
                  onClick={() => runAction('game:readyNext')}
                >
                  {me?.readyNext ? 'Waiting for other players...' : "I've Seen My Role — Ready"}
                </button>
                {isHost && (
                  <button
                    type="button"
                    className="btn btn-ghost"
                    onClick={() => runAction('game:hostAdvance')}
                  >
                    <SkipForward size={15} /> Begin Night 1 Now
                  </button>
                )}
              </div>
            </div>
          )}

          {room.phase === PHASES.NIGHT && (
            <div className="card stack-md">
              <div className="row-between">
                <div className="row">
                  <Moon size={20} color="var(--mafia-text)" />
                  <h2 style={{ margin: 0 }}>Night {room.round}</h2>
                </div>
                <span className="badge badge-mafia">Cover of Darkness</span>
              </div>

              {isMafia && me?.alive ? (
                <>
                  <p className="muted small" style={{ margin: 0 }}>
                    Select a living Civilian to eliminate tonight. If there are multiple Mafia,
                    majority pick wins (ties break randomly).
                  </p>
                  <PlayerRoster
                    players={room.players}
                    hostId={room.hostId}
                    myPlayerId={room.myPlayerId}
                    selectedId={room.myNightVote}
                    selectableFilter={(p) => p.alive && p.role !== ROLES.MAFIA}
                    onSelect={(targetId) => runAction('game:nightVote', { targetId })}
                    votersByTarget={nightVoteSummary}
                  />
                  {room.myNightVote && (
                    <div className="alert alert-info small">
                      Target locked:{' '}
                      <strong>
                        {room.players.find((p) => p.id === room.myNightVote)?.name}
                      </strong>
                      . Waiting for any remaining Mafia...
                    </div>
                  )}
                </>
              ) : (
                <div className="card-subtle center stack-sm" style={{ padding: '28px 16px' }}>
                  <Moon size={34} color="var(--text-muted)" style={{ margin: '0 auto' }} />
                  <h3 style={{ margin: 0 }}>
                    {me?.alive ? 'You are asleep...' : 'Watching from the shadows'}
                  </h3>
                  <p className="muted small" style={{ margin: 0 }}>
                    The Mafia are choosing their target. Dawn will break shortly.
                  </p>
                </div>
              )}

              {isHost && (
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  onClick={() => runAction('game:hostAdvance')}
                >
                  <SkipForward size={14} /> Host: Resolve Night Now
                </button>
              )}
            </div>
          )}

          {room.phase === PHASES.DAWN && (
            <div className="card stack-md center">
              <Sun size={34} color="var(--gold-text)" style={{ margin: '0 auto' }} />
              <h2 style={{ margin: 0 }}>Dawn — Day {room.round}</h2>
              <p style={{ fontSize: '1.08rem', margin: 0 }}>{room.lastEvent?.message}</p>
              {room.lastEvent?.eliminatedRole && (
                <div>
                  <span
                    className={`badge ${
                      room.lastEvent.eliminatedRole === ROLES.MAFIA ? 'badge-mafia' : 'badge-civilian'
                    }`}
                  >
                    {room.lastEvent.eliminatedName} was{' '}
                    {room.lastEvent.eliminatedRole === ROLES.MAFIA ? 'Mafia' : 'a Civilian'}
                  </span>
                </div>
              )}

              <PlayerRoster players={room.players} hostId={room.hostId} myPlayerId={room.myPlayerId} showReady />

              <div className="row" style={{ justifyContent: 'center', flexWrap: 'wrap' }}>
                {me?.alive && (
                  <button
                    type="button"
                    className="btn btn-gold btn-lg"
                    disabled={me?.readyNext}
                    onClick={() => runAction('game:readyNext')}
                  >
                    {me?.readyNext ? 'Waiting for others...' : 'Continue to Discussion'}
                  </button>
                )}
                {isHost && (
                  <button
                    type="button"
                    className="btn btn-ghost"
                    onClick={() => runAction('game:hostAdvance')}
                  >
                    <SkipForward size={15} /> Start Discussion Now
                  </button>
                )}
              </div>
            </div>
          )}

          {room.phase === PHASES.DAY_DISCUSSION && (
            <div className="card stack-md">
              <div className="row-between">
                <div className="row">
                  <Sun size={20} color="var(--gold-text)" />
                  <h2 style={{ margin: 0 }}>Day {room.round} Discussion</h2>
                </div>
                <span className="badge badge-gold">Debate</span>
              </div>
              <p className="muted small" style={{ margin: 0 }}>
                Use the town chat (or voice) to debate who is Mafia. Vote opens when the timer ends
                or a majority clicks Ready to Vote.
              </p>

              <PlayerRoster
                players={room.players}
                hostId={room.hostId}
                myPlayerId={room.myPlayerId}
                showReady
                showConnection
              />

              <div className="row-wrap">
                {me?.alive && (
                  <button
                    type="button"
                    className="btn btn-primary"
                    disabled={me?.readyNext}
                    onClick={() => runAction('game:readyNext')}
                  >
                    {me?.readyNext ? 'Ready to Vote ✓' : 'Ready to Vote'}
                  </button>
                )}
                {isHost && (
                  <button
                    type="button"
                    className="btn btn-gold"
                    onClick={() => runAction('game:hostAdvance')}
                  >
                    <SkipForward size={15} /> Open Voting Now
                  </button>
                )}
              </div>
            </div>
          )}

          {room.phase === PHASES.DAY_VOTING && (
            <div className="card stack-md">
              <div className="row-between">
                <div className="row">
                  <Vote size={20} color="var(--gold-text)" />
                  <h2 style={{ margin: 0 }}>Day {room.round} Vote</h2>
                </div>
                <span className="badge badge-gold">
                  {room.settings.anonymousVotes ? 'Anonymous' : 'Public'}
                </span>
              </div>

              <p className="muted small" style={{ margin: 0 }}>
                {me?.alive
                  ? 'Select a living player to vote out, or skip elimination. Tie votes eliminate nobody.'
                  : 'You are eliminated and cannot vote.'}
              </p>

              <PlayerRoster
                players={room.players}
                hostId={room.hostId}
                myPlayerId={room.myPlayerId}
                selectedId={room.myDayVote}
                selectableFilter={(p) => Boolean(me?.alive) && p.alive}
                onSelect={(targetId) => runAction('game:dayVote', { targetId })}
                voteCounts={room.settings.anonymousVotes ? {} : voteCounts}
                votersByTarget={room.settings.anonymousVotes ? {} : votersByTarget}
                showDayVoted={room.settings.anonymousVotes}
              />

              {me?.alive && (
                <button
                  type="button"
                  className={`btn ${room.myDayVote === 'skip' ? 'btn-gold' : ''}`}
                  onClick={() => runAction('game:dayVote', { targetId: 'skip' })}
                >
                  Skip Elimination {skipVoters.length > 0 && !room.settings.anonymousVotes ? `(${skipVoters.length}: ${skipVoters.join(', ')})` : ''}
                </button>
              )}

              {isHost && (
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  onClick={() => runAction('game:hostAdvance')}
                >
                  <SkipForward size={14} /> Host: Close Voting Now
                </button>
              )}
            </div>
          )}

          {room.phase === PHASES.DAY_RESULT && (
            <div className="card stack-md center">
              <Vote size={32} color="var(--gold-text)" style={{ margin: '0 auto' }} />
              <h2 style={{ margin: 0 }}>Day {room.round} Verdict</h2>
              <p style={{ fontSize: '1.08rem', margin: 0 }}>{room.lastEvent?.message}</p>
              {room.lastEvent?.eliminatedRole && (
                <div>
                  <span
                    className={`badge ${
                      room.lastEvent.eliminatedRole === ROLES.MAFIA ? 'badge-mafia' : 'badge-civilian'
                    }`}
                  >
                    {room.lastEvent.eliminatedName} was{' '}
                    {room.lastEvent.eliminatedRole === ROLES.MAFIA ? 'Mafia' : 'a Civilian'}
                  </span>
                </div>
              )}

              <PlayerRoster
                players={room.players}
                hostId={room.hostId}
                myPlayerId={room.myPlayerId}
                voteCounts={voteCounts}
                votersByTarget={votersByTarget}
                showReady
              />

              <div className="row" style={{ justifyContent: 'center', flexWrap: 'wrap' }}>
                {me?.alive && (
                  <button
                    type="button"
                    className="btn btn-primary btn-lg"
                    disabled={me?.readyNext}
                    onClick={() => runAction('game:readyNext')}
                  >
                    {me?.readyNext ? 'Waiting for others...' : `Begin Night ${room.round + 1}`}
                  </button>
                )}
                {isHost && (
                  <button
                    type="button"
                    className="btn btn-ghost"
                    onClick={() => runAction('game:hostAdvance')}
                  >
                    <SkipForward size={15} /> Start Night Now
                  </button>
                )}
              </div>
            </div>
          )}

          {room.phase === PHASES.GAME_OVER && (
            <div className="card stack-md center">
              <Trophy
                size={42}
                color={room.winnerInfo?.winner === ROLES.MAFIA ? 'var(--mafia-text)' : 'var(--civilian-icon)'}
                style={{ margin: '0 auto' }}
              />
              <div>
                <span
                  className={`badge ${
                    room.winnerInfo?.winner === ROLES.MAFIA ? 'badge-mafia' : 'badge-civilian'
                  }`}
                >
                  Game Over
                </span>
                <h1 style={{ margin: '8px 0 4px', fontSize: '2rem' }}>
                  {room.winnerInfo?.winner === ROLES.MAFIA ? 'Mafia Wins!' : 'Civilians Win!'}
                </h1>
                <p className="muted" style={{ margin: 0 }}>{room.winnerInfo?.reason}</p>
              </div>

              <PlayerRoster players={room.players} hostId={room.hostId} myPlayerId={room.myPlayerId} />

              {isHost ? (
                <button
                  type="button"
                  className="btn btn-primary btn-lg"
                  onClick={() => runAction('game:returnToLobby')}
                >
                  Return to Lobby for Next Round
                </button>
              ) : (
                <div className="muted small">Waiting for host to return to lobby...</div>
              )}
            </div>
          )}
        </div>

        {/* RIGHT SIDEBAR: SECRET ROLE PEEK + CHAT */}
        <div className="stack-md">
          {room.myRole && room.phase !== PHASES.LOBBY && (
            <div className="card-subtle stack-sm">
              <div className="row-between">
                <span className="label" style={{ margin: 0 }}>Your Secret Identity</span>
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  onClick={() => setPeekRole((v) => !v)}
                >
                  {peekRole ? <EyeOff size={14} /> : <Eye size={14} />}
                  {peekRole ? 'Hide' : 'Peek'}
                </button>
              </div>

              {peekRole ? (
                <div className="stack-sm">
                  <div className="row">
                    {isMafia ? <Skull size={18} color="var(--mafia-text)" /> : <Shield size={18} color="var(--civilian-icon)" />}
                    <strong style={{ color: isMafia ? 'var(--mafia-text)' : 'var(--civilian-text)' }}>
                      {isMafia ? 'MAFIA' : 'CIVILIAN'}
                    </strong>
                  </div>
                  {isMafia && mafiaTeammates.length > 0 && (
                    <div className="small muted">
                      Teammates: {mafiaTeammates.map((t) => t.name).join(', ')}
                    </div>
                  )}
                </div>
              ) : (
                <div className="muted small">Hidden (tap Peek to view)</div>
              )}
            </div>
          )}

          <div className="card stack-sm" style={{ padding: 16 }}>
            <div className="row-between">
              <div className="row">
                <button
                  type="button"
                  className={`btn btn-sm ${chatTab === 'public' ? 'btn-secondary' : 'btn-ghost'}`}
                  onClick={() => setChatTab('public')}
                >
                  Town Log &amp; Chat
                </button>
                {(isMafia || room.phase === PHASES.GAME_OVER) && (
                  <button
                    type="button"
                    className={`btn btn-sm ${chatTab === 'mafia' ? 'btn-primary' : 'btn-ghost'}`}
                    onClick={() => setChatTab('mafia')}
                  >
                    Mafia Chat
                  </button>
                )}
              </div>
            </div>

            <div className="chat-feed">
              {activeMessages.length === 0 ? (
                <div className="muted small center" style={{ padding: '18px 0' }}>
                  No messages yet.
                </div>
              ) : (
                activeMessages.map((msg) => (
                  <div
                    key={msg.id}
                    className={`chat-item ${msg.system ? 'system' : ''} ${chatTab === 'mafia' ? 'mafia' : ''}`}
                  >
                    {!msg.system && <strong>{msg.senderName}: </strong>}
                    <span>{msg.text}</span>
                  </div>
                ))
              )}
              <div ref={chatBottomRef} />
            </div>

            <form onSubmit={sendChat} className="row" style={{ marginTop: 4 }}>
              <input
                className="input"
                maxLength={280}
                disabled={chatTab === 'mafia' ? !canSendMafia : !canSendPublic}
                placeholder={
                  chatTab === 'mafia'
                    ? canSendMafia
                      ? 'Message fellow Mafia...'
                      : 'Mafia chat closed'
                    : canSendPublic
                    ? 'Message the town...'
                    : 'Eliminated players cannot chat'
                }
                value={chatInput}
                onChange={(e) => setChatInput(e.target.value)}
              />
              <button
                type="submit"
                className="btn btn-primary"
                disabled={chatTab === 'mafia' ? !canSendMafia : !canSendPublic}
                aria-label="Send message"
              >
                <Send size={15} />
              </button>
            </form>
          </div>
        </div>
      </div>
    </div>
  );
}
