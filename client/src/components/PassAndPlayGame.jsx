import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Users,
  Plus,
  Trash2,
  Play,
  Moon,
  Sun,
  Vote,
  Trophy,
  RotateCcw,
  Pause,
  Shield,
  Skull,
  Eye,
  Clock,
} from 'lucide-react';
import {
  ROLES,
  PHASES,
  MIN_PLAYERS,
  MAX_PLAYERS,
  getMaxMafiaCount,
  getRecommendedMafiaCount,
  assignRoles,
  checkWinner,
  resolveNightVotes,
  resolveDayVotes,
  applyElimination,
  sanitizeText,
} from '@shared/gameEngine.js';
import RoleCard from './RoleCard.jsx';
import PlayerRoster from './PlayerRoster.jsx';
import { playDawnCue, playNightCue, playVictoryCue, playVoteCue } from '../utils/sound.js';

const DEFAULT_NAMES = ['Alex', 'Blake', 'Casey', 'Dana', 'Elena', 'Frank'];

function formatSeconds(sec) {
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

export default function PassAndPlayGame({ onExit, onPhaseTheme }) {
  const [phase, setPhase] = useState(PHASES.LOBBY);
  const [setupNames, setSetupNames] = useState(DEFAULT_NAMES);
  const [newPlayerName, setNewPlayerName] = useState('');
  const [mafiaCount, setMafiaCount] = useState(1);
  const [discussionSeconds, setDiscussionSeconds] = useState(90);
  const [secretBallot, setSecretBallot] = useState(false);
  const [revealRoleOnDeath, setRevealRoleOnDeath] = useState(true);
  const [setupError, setSetupError] = useState('');

  const [players, setPlayers] = useState([]);
  const [round, setRound] = useState(1);
  const [history, setHistory] = useState([]);
  const [lastEvent, setLastEvent] = useState(null);
  const [winnerInfo, setWinnerInfo] = useState(null);

  // Sequential pass-and-play turn states
  const [turnIndex, setTurnIndex] = useState(0);
  const [curtainOpen, setCurtainOpen] = useState(false);
  const [cardFlipped, setCardFlipped] = useState(false);

  // Night & Day vote maps
  const [nightVotes, setNightVotes] = useState({});
  const [selectedNightTarget, setSelectedNightTarget] = useState(null);
  const [dayVotes, setDayVotes] = useState({});
  const [selectedDayTarget, setSelectedDayTarget] = useState(null);

  // Discussion timer
  const [timerLeft, setTimerLeft] = useState(0);
  const [timerPaused, setTimerPaused] = useState(false);

  const prevPhaseRef = useRef(phase);
  useEffect(() => {
    if (phase === PHASES.NIGHT) {
      onPhaseTheme?.('night');
    } else if (
      phase === PHASES.DAWN ||
      phase === PHASES.DAY_DISCUSSION ||
      phase === PHASES.DAY_VOTING ||
      phase === PHASES.DAY_RESULT
    ) {
      onPhaseTheme?.('day');
    } else {
      onPhaseTheme?.('default');
    }

    if (prevPhaseRef.current !== phase) {
      prevPhaseRef.current = phase;
      if (phase === PHASES.NIGHT) playNightCue();
      else if (phase === PHASES.DAWN) playDawnCue();
      else if (phase === PHASES.DAY_VOTING) playVoteCue();
      else if (phase === PHASES.GAME_OVER) {
        playVictoryCue(winnerInfo?.winner === ROLES.MAFIA);
      }
    }
  }, [phase, winnerInfo, onPhaseTheme]);

  useEffect(() => {
    if (phase !== PHASES.DAY_DISCUSSION || discussionSeconds <= 0 || timerPaused || timerLeft <= 0) {
      return undefined;
    }
    const id = setInterval(() => {
      setTimerLeft((prev) => (prev > 0 ? prev - 1 : 0));
    }, 1000);
    return () => clearInterval(id);
  }, [phase, discussionSeconds, timerPaused, timerLeft]);

  const maxMafia = getMaxMafiaCount(Math.max(MIN_PLAYERS, setupNames.length));
  const clampedMafiaCount = Math.max(1, Math.min(maxMafia, mafiaCount));

  const livingPlayers = useMemo(() => players.filter((p) => p.alive), [players]);

  function addPlayer(e) {
    e.preventDefault();
    setSetupError('');
    const trimmed = sanitizeText(newPlayerName, 24);
    if (!trimmed) return;
    if (setupNames.length >= MAX_PLAYERS) {
      setSetupError(`Maximum ${MAX_PLAYERS} players supported.`);
      return;
    }
    if (setupNames.some((n) => n.toLowerCase() === trimmed.toLowerCase())) {
      setSetupError('Player names must be unique.');
      return;
    }
    const next = [...setupNames, trimmed];
    setSetupNames(next);
    setMafiaCount(getRecommendedMafiaCount(next.length));
    setNewPlayerName('');
  }

  function removePlayer(idx) {
    const next = setupNames.filter((_, i) => i !== idx);
    setSetupNames(next);
    setMafiaCount((prev) => Math.max(1, Math.min(getMaxMafiaCount(Math.max(MIN_PLAYERS, next.length)), prev)));
  }

  function startMatch(namesToUse = setupNames) {
    setSetupError('');
    if (namesToUse.length < MIN_PLAYERS) {
      setSetupError(`Add at least ${MIN_PLAYERS} players to start.`);
      return;
    }
    const descriptors = namesToUse.map((name, idx) => ({
      id: `local_${idx + 1}`,
      name,
    }));
    const assigned = assignRoles(descriptors, clampedMafiaCount);
    setPlayers(assigned);
    setRound(1);
    setHistory([]);
    setLastEvent(null);
    setWinnerInfo(null);
    setNightVotes({});
    setSelectedNightTarget(null);
    setDayVotes({});
    setSelectedDayTarget(null);
    setTimerPaused(false);
    setTurnIndex(0);
    setCurtainOpen(false);
    setCardFlipped(false);
    setPhase(PHASES.ROLE_REVEAL);
  }

  function advanceRoleReveal() {
    setCardFlipped(false);
    setCurtainOpen(false);
    if (turnIndex + 1 < players.length) {
      setTurnIndex(turnIndex + 1);
    } else {
      startNightPhase();
    }
  }

  function startNightPhase() {
    setNightVotes({});
    setSelectedNightTarget(null);
    setTurnIndex(0);
    setCurtainOpen(false);
    setPhase(PHASES.NIGHT);
  }

  function finishPlayerNightTurn() {
    if (phase !== PHASES.NIGHT || !curtainOpen) return;
    const current = livingPlayers[turnIndex];
    if (!current) return;
    if (current.role === ROLES.MAFIA && !selectedNightTarget) return;
    const updatedVotes = { ...nightVotes };
    if (current.role === ROLES.MAFIA && selectedNightTarget) {
      updatedVotes[current.id] = selectedNightTarget;
    }

    setNightVotes(updatedVotes);
    setSelectedNightTarget(null);
    setCurtainOpen(false);

    if (turnIndex + 1 < livingPlayers.length) {
      setTurnIndex(turnIndex + 1);
      return;
    }

    // Resolve night
    const { eliminatedId } = resolveNightVotes(players, updatedVotes);
    const { players: nextPlayers, eliminatedPlayer } = applyElimination(
      players,
      eliminatedId,
      round,
      'mafia'
    );
    setPlayers(nextPlayers);

    const msg = eliminatedPlayer
      ? `${eliminatedPlayer.name} was eliminated during Night ${round}.`
      : `Dawn broke on Day ${round} — nobody was eliminated.`;

    setLastEvent({
      type: 'night',
      eliminatedPlayer,
      message: msg,
    });
    setHistory((prev) => [...prev, { round, phase: 'Night', text: msg }]);

    const win = checkWinner(nextPlayers);
    if (win) {
      setWinnerInfo(win);
      setPhase(PHASES.GAME_OVER);
    } else {
      setPhase(PHASES.DAWN);
    }
  }

  function startDayDiscussion() {
    setTimerLeft(discussionSeconds);
    setTimerPaused(false);
    setPhase(PHASES.DAY_DISCUSSION);
  }

  function startDayVoting() {
    setDayVotes({});
    setSelectedDayTarget(null);
    setTurnIndex(0);
    setCurtainOpen(false);
    setPhase(PHASES.DAY_VOTING);
  }

  function finalizeDayVotes(finalVotes) {
    const resolution = resolveDayVotes(players, finalVotes);
    const { players: nextPlayers, eliminatedPlayer } = applyElimination(
      players,
      resolution.eliminatedId,
      round,
      'town'
    );
    setPlayers(nextPlayers);

    const msg = eliminatedPlayer
      ? `${eliminatedPlayer.name} was voted out by the town on Day ${round}.`
      : resolution.reason;

    setLastEvent({
      type: 'day',
      eliminatedPlayer,
      voteCounts: resolution.voteCounts,
      message: msg,
    });
    setHistory((prev) => [...prev, { round, phase: 'Day', text: msg }]);

    const win = checkWinner(nextPlayers);
    if (win) {
      setWinnerInfo(win);
      setPhase(PHASES.GAME_OVER);
    } else {
      setPhase(PHASES.DAY_RESULT);
    }
  }

  function submitSecretBallot() {
    if (phase !== PHASES.DAY_VOTING || !curtainOpen || !selectedDayTarget) return;
    const current = livingPlayers[turnIndex];
    if (!current) return;
    const updated = { ...dayVotes, [current.id]: selectedDayTarget };
    setDayVotes(updated);
    setSelectedDayTarget(null);
    setCurtainOpen(false);

    if (turnIndex + 1 < livingPlayers.length) {
      setTurnIndex(turnIndex + 1);
    } else {
      finalizeDayVotes(updated);
    }
  }

  function submitGroupVote(targetId) {
    // Represent group consensus as a unanimous vote from living players
    const consensusVotes = {};
    for (const p of livingPlayers) {
      consensusVotes[p.id] = targetId;
    }
    finalizeDayVotes(consensusVotes);
  }

  // --- RENDERING BY PHASE ---

  if (phase === PHASES.LOBBY) {
    return (
      <div className="container container-narrow stack-lg">
        <div className="row-between">
          <div>
            <h1 style={{ margin: 0, fontSize: '1.65rem' }}>Local Pass &amp; Play</h1>
            <p className="muted small" style={{ margin: '4px 0 0' }}>
              Pass one device around the table. Roles and night actions stay hidden behind privacy curtains.
            </p>
          </div>
          <button
            type="button"
            className="btn btn-ghost"
            style={{ flexShrink: 0, whiteSpace: 'nowrap' }}
            onClick={onExit}
          >
            Back Home
          </button>
        </div>

        <div className="card stack-md">
          <div className="row-between">
            <div className="row">
              <Users size={18} color="var(--civilian-icon)" />
              <strong>Players ({setupNames.length}/{MAX_PLAYERS})</strong>
            </div>
            <span className="muted small">Min {MIN_PLAYERS} required</span>
          </div>

          {setupError && <div className="alert alert-error">{setupError}</div>}

          <form onSubmit={addPlayer} className="row">
            <input
              className="input"
              maxLength={24}
              placeholder="Add player name..."
              value={newPlayerName}
              onChange={(e) => setNewPlayerName(e.target.value)}
            />
            <button type="submit" className="btn btn-secondary">
              <Plus size={16} /> Add
            </button>
          </form>

          <div className="roster-grid">
            {setupNames.map((name, idx) => (
              <div key={`${name}-${idx}`} className="card-subtle row-between" style={{ padding: '10px 12px' }}>
                <span className="player-name">{name}</span>
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  style={{ padding: 4 }}
                  onClick={() => removePlayer(idx)}
                  aria-label={`Remove ${name}`}
                >
                  <Trash2 size={14} />
                </button>
              </div>
            ))}
          </div>

          <div className="divider" />

          <div className="grid-2">
            <div>
              <label className="label" htmlFor="local-mafia-count">
                Mafia Count (Recommended: {getRecommendedMafiaCount(setupNames.length)})
              </label>
              <select
                id="local-mafia-count"
                className="select"
                value={clampedMafiaCount}
                onChange={(e) => setMafiaCount(Number(e.target.value))}
              >
                {Array.from({ length: maxMafia }, (_, i) => i + 1).map((n) => (
                  <option key={n} value={n}>
                    {n} Mafia ({Math.max(0, setupNames.length - n)} Civilians)
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="label" htmlFor="local-timer">
                Day Discussion Timer
              </label>
              <select
                id="local-timer"
                className="select"
                value={discussionSeconds}
                onChange={(e) => setDiscussionSeconds(Number(e.target.value))}
              >
                <option value={0}>No time limit</option>
                <option value={60}>1 minute</option>
                <option value={90}>1 min 30 sec</option>
                <option value={120}>2 minutes</option>
                <option value={180}>3 minutes</option>
              </select>
            </div>

            <div>
              <label className="label" htmlFor="local-voting-style">
                Day Voting Style
              </label>
              <select
                id="local-voting-style"
                className="select"
                value={secretBallot ? 'secret' : 'group'}
                onChange={(e) => setSecretBallot(e.target.value === 'secret')}
              >
                <option value="group">Quick Group Vote (Out Loud)</option>
                <option value="secret">Secret Ballot (Pass Device)</option>
              </select>
            </div>

            <div>
              <label className="label" htmlFor="local-reveal-death">
                Reveal Role on Elimination
              </label>
              <select
                id="local-reveal-death"
                className="select"
                value={revealRoleOnDeath ? 'yes' : 'no'}
                onChange={(e) => setRevealRoleOnDeath(e.target.value === 'yes')}
              >
                <option value="yes">Yes — show Mafia/Civilian</option>
                <option value="no">No — keep secret until end</option>
              </select>
            </div>
          </div>

          <button
            type="button"
            className="btn btn-primary btn-lg btn-full"
            disabled={setupNames.length < MIN_PLAYERS}
            onClick={() => startMatch()}
          >
            <Play size={18} /> Deal Secret Roles &amp; Start
          </button>
        </div>
      </div>
    );
  }

  if (phase === PHASES.ROLE_REVEAL) {
    const current = players[turnIndex];
    const teammates =
      current.role === ROLES.MAFIA
        ? players.filter((p) => p.role === ROLES.MAFIA && p.id !== current.id)
        : [];

    return (
      <div className="container container-narrow stack-lg">
        <div className="phase-banner">
          <div className="row">
            <Eye size={18} color="var(--gold)" />
            <strong>Role Reveal</strong>
          </div>
          <span className="badge">
            Player {turnIndex + 1} of {players.length}
          </span>
        </div>

        <div className="card stack-lg center" style={{ padding: '32px 24px' }}>
          {!curtainOpen ? (
            <div className="stack-md" style={{ alignItems: 'center' }}>
              <div className="muted small">Pass the device to</div>
              <h2 style={{ margin: 0, fontSize: '2rem' }}>{current.name}</h2>
              <p className="muted small" style={{ maxWidth: 380, margin: 0 }}>
                Make sure nobody else can see the screen before uncovering your dossier.
              </p>
              <button
                type="button"
                className="btn btn-primary btn-lg"
                onClick={() => {
                  setCurtainOpen(true);
                  setCardFlipped(false);
                }}
              >
                I am {current.name} — Show Card
              </button>
            </div>
          ) : (
            <div className="stack-md">
              <div>
                <div className="muted small">Secret role for</div>
                <h2 style={{ margin: '4px 0 0', fontSize: '1.5rem' }}>{current.name}</h2>
              </div>

              <RoleCard
                role={current.role}
                revealed={cardFlipped}
                onToggleReveal={() => setCardFlipped((v) => !v)}
                teammates={teammates}
              />

              <button
                type="button"
                className="btn btn-secondary btn-lg"
                onClick={advanceRoleReveal}
              >
                {turnIndex + 1 < players.length
                  ? `Hide & Pass to ${players[turnIndex + 1].name}`
                  : 'Hide & Begin Night 1'}
              </button>
            </div>
          )}
        </div>
      </div>
    );
  }

  if (phase === PHASES.NIGHT) {
    const current = livingPlayers[turnIndex];
    const isMafia = current.role === ROLES.MAFIA;
    const livingMafia = livingPlayers.filter((p) => p.role === ROLES.MAFIA);
    const livingCivilians = livingPlayers.filter((p) => p.role === ROLES.CIVILIAN);
    const otherMafiaVotes = Object.entries(nightVotes).filter(([id]) => id !== current.id);

    return (
      <div className="container container-narrow stack-lg">
        <div className="phase-banner night">
          <div className="row">
            <Moon size={18} color="var(--mafia-text)" />
            <strong>Night {round}</strong>
          </div>
          <span className="badge badge-mafia">
            Turn {turnIndex + 1} of {livingPlayers.length}
          </span>
        </div>

        <div className="card stack-lg">
          {!curtainOpen ? (
            <div className="stack-md center" style={{ alignItems: 'center', padding: '20px 0' }}>
              <div className="muted small">Everyone close your eyes. Pass the device to</div>
              <h2 style={{ margin: 0, fontSize: '2rem' }}>{current.name}</h2>
              <p className="muted small" style={{ maxWidth: 420, margin: 0 }}>
                Every living player takes a turn at night so Civilians stay indistinguishable from Mafia.
              </p>
              <button
                type="button"
                className="btn btn-primary btn-lg"
                onClick={() => setCurtainOpen(true)}
              >
                I am {current.name} — Open Turn
              </button>
            </div>
          ) : isMafia ? (
            <div className="stack-md">
              <div className="row-between">
                <div>
                  <span className="badge badge-mafia">Mafia Action</span>
                  <h2 style={{ margin: '8px 0 0', fontSize: '1.4rem' }}>
                    Choose a Civilian to eliminate
                  </h2>
                </div>
                <Skull size={26} color="var(--mafia-text)" />
              </div>

              {livingMafia.length > 1 && (
                <div className="alert alert-info small">
                  <strong>Living Mafia:</strong>{' '}
                  {livingMafia.map((m) => m.name).join(', ')}
                  {otherMafiaVotes.length > 0 && (
                    <div style={{ marginTop: 4 }}>
                      Votes cast tonight:{' '}
                      {otherMafiaVotes
                        .map(([voterId, targetId]) => {
                          const v = players.find((p) => p.id === voterId)?.name;
                          const t = players.find((p) => p.id === targetId)?.name;
                          return `${v} → ${t}`;
                        })
                        .join(' · ')}
                    </div>
                  )}
                </div>
              )}

              <PlayerRoster
                players={livingCivilians}
                selectedId={selectedNightTarget}
                selectableFilter={() => true}
                onSelect={setSelectedNightTarget}
              />

              <button
                type="button"
                className="btn btn-primary btn-lg btn-full"
                disabled={!selectedNightTarget}
                onClick={finishPlayerNightTurn}
              >
                Confirm Target &amp; Hide Screen
              </button>
            </div>
          ) : (
            <div className="stack-md center" style={{ alignItems: 'center', padding: '16px 0' }}>
              <Shield size={36} color="var(--civilian-icon)" />
              <span className="badge badge-civilian">Civilian — Keep Eyes Shut</span>
              <h2 style={{ margin: 0 }}>Stay Quiet Tonight</h2>
              <p className="muted small" style={{ maxWidth: 420, margin: 0 }}>
                Take a couple seconds before tapping continue so nobody at the table can deduce
                your role by how fast you pass the device.
              </p>
              <button
                type="button"
                className="btn btn-secondary btn-lg"
                onClick={finishPlayerNightTurn}
              >
                Finish Night Turn &amp; Hide Screen
              </button>
            </div>
          )}
        </div>
      </div>
    );
  }

  if (phase === PHASES.DAWN) {
    const victim = lastEvent?.eliminatedPlayer;
    return (
      <div className="container container-narrow stack-lg">
        <div className="phase-banner day">
          <div className="row">
            <Sun size={18} color="var(--gold-text)" />
            <strong>Dawn — Day {round}</strong>
          </div>
          <span className="badge badge-gold">{livingPlayers.length} Alive</span>
        </div>

        <div className="card stack-md center" style={{ padding: '32px 24px' }}>
          <h2 style={{ margin: 0, fontSize: '1.65rem' }}>Morning Report</h2>
          <p style={{ fontSize: '1.08rem', margin: 0 }}>{lastEvent?.message}</p>
          {victim && revealRoleOnDeath && (
            <div>
              <span className={`badge ${victim.role === ROLES.MAFIA ? 'badge-mafia' : 'badge-civilian'}`}>
                {victim.name} was {victim.role === ROLES.MAFIA ? 'Mafia' : 'a Civilian'}
              </span>
            </div>
          )}

          <div className="divider" />

          <PlayerRoster
            players={players.map((p) => ({
              ...p,
              role: !p.alive && revealRoleOnDeath ? p.role : null,
            }))}
          />

          <button
            type="button"
            className="btn btn-gold btn-lg"
            onClick={startDayDiscussion}
          >
            Start Day {round} Discussion
          </button>
        </div>
      </div>
    );
  }

  if (phase === PHASES.DAY_DISCUSSION) {
    return (
      <div className="container container-narrow stack-lg">
        <div className="phase-banner day">
          <div className="row">
            <Sun size={18} color="var(--gold-text)" />
            <strong>Day {round} Discussion</strong>
          </div>
          {discussionSeconds > 0 && (
            <div className="row">
              <span className={`timer-pill ${timerLeft <= 15 ? 'urgent' : ''}`}>
                <Clock size={14} style={{ verticalAlign: 'middle', marginRight: 6 }} />
                {formatSeconds(timerLeft)}
              </span>
              <button
                type="button"
                className="btn btn-sm"
                aria-label={timerPaused ? 'Resume discussion timer' : 'Pause discussion timer'}
                title={timerPaused ? 'Resume timer' : 'Pause timer'}
                onClick={() => setTimerPaused((p) => !p)}
              >
                {timerPaused ? <Play size={14} /> : <Pause size={14} />}
              </button>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => setTimerLeft((t) => t + 30)}
              >
                +30s
              </button>
            </div>
          )}
        </div>

        <div className="card stack-md">
          <h2 style={{ margin: 0 }}>Debate &amp; Find the Mafia</h2>
          <p className="muted small" style={{ margin: 0 }}>
            Discuss who seemed suspicious during Night {round}. When the town is ready, move to the vote.
          </p>

          <PlayerRoster
            players={players.map((p) => ({
              ...p,
              role: !p.alive && revealRoleOnDeath ? p.role : null,
            }))}
          />

          <button
            type="button"
            className="btn btn-primary btn-lg btn-full"
            onClick={startDayVoting}
          >
            <Vote size={18} /> Proceed to Day {round} Vote
          </button>
        </div>
      </div>
    );
  }

  if (phase === PHASES.DAY_VOTING) {
    if (!secretBallot) {
      return (
        <div className="container container-narrow stack-lg">
          <div className="phase-banner day">
            <div className="row">
              <Vote size={18} color="var(--gold-text)" />
              <strong>Day {round} — Group Vote</strong>
            </div>
            <span className="badge badge-gold">{livingPlayers.length} Living Voters</span>
          </div>

          <div className="card stack-md">
            <h2 style={{ margin: 0 }}>Who did the town vote to eliminate?</h2>
            <p className="muted small" style={{ margin: 0 }}>
              Count raised hands together, then select the eliminated player (or skip if tied / no majority).
            </p>

            <PlayerRoster
              players={players.map((p) => ({
                ...p,
                role: !p.alive && revealRoleOnDeath ? p.role : null,
              }))}
              selectedId={selectedDayTarget}
              selectableFilter={(p) => p.alive}
              onSelect={setSelectedDayTarget}
            />

            <div className="row" style={{ flexWrap: 'wrap' }}>
              <button
                type="button"
                className="btn btn-primary btn-lg"
                style={{ flex: 1 }}
                disabled={!selectedDayTarget}
                onClick={() => submitGroupVote(selectedDayTarget)}
              >
                Eliminate Selected Player
              </button>
              <button
                type="button"
                className="btn btn-lg"
                onClick={() => submitGroupVote('skip')}
              >
                Skip / Tie (Eliminate Nobody)
              </button>
            </div>
          </div>
        </div>
      );
    }

    const current = livingPlayers[turnIndex];
    return (
      <div className="container container-narrow stack-lg">
        <div className="phase-banner day">
          <div className="row">
            <Vote size={18} color="var(--gold-text)" />
            <strong>Day {round} — Secret Ballot</strong>
          </div>
          <span className="badge badge-gold">
            Voter {turnIndex + 1} of {livingPlayers.length}
          </span>
        </div>

        <div className="card stack-md">
          {!curtainOpen ? (
            <div className="stack-md center" style={{ alignItems: 'center', padding: '20px 0' }}>
              <div className="muted small">Pass the device to</div>
              <h2 style={{ margin: 0, fontSize: '2rem' }}>{current.name}</h2>
              <button
                type="button"
                className="btn btn-primary btn-lg"
                onClick={() => setCurtainOpen(true)}
              >
                I am {current.name} — Cast Ballot
              </button>
            </div>
          ) : (
            <div className="stack-md">
              <h2 style={{ margin: 0 }}>{current.name}, cast your vote</h2>
              <PlayerRoster
                players={players.map((p) => ({
                  ...p,
                  role: !p.alive && revealRoleOnDeath ? p.role : null,
                }))}
                selectedId={selectedDayTarget}
                selectableFilter={(p) => p.alive && p.id !== current.id}
                onSelect={setSelectedDayTarget}
              />

              <button
                type="button"
                className={`btn ${selectedDayTarget === 'skip' ? 'btn-gold' : ''}`}
                onClick={() => setSelectedDayTarget('skip')}
              >
                Skip Elimination (Abstain)
              </button>

              <button
                type="button"
                className="btn btn-primary btn-lg btn-full"
                disabled={!selectedDayTarget}
                onClick={submitSecretBallot}
              >
                Lock In Ballot &amp; Hide Screen
              </button>
            </div>
          )}
        </div>
      </div>
    );
  }

  if (phase === PHASES.DAY_RESULT) {
    const victim = lastEvent?.eliminatedPlayer;
    return (
      <div className="container container-narrow stack-lg">
        <div className="phase-banner day">
          <div className="row">
            <Vote size={18} color="var(--gold-text)" />
            <strong>Day {round} Verdict</strong>
          </div>
        </div>

        <div className="card stack-md center" style={{ padding: '32px 24px' }}>
          <h2 style={{ margin: 0, fontSize: '1.65rem' }}>Town Verdict</h2>
          <p style={{ fontSize: '1.08rem', margin: 0 }}>{lastEvent?.message}</p>
          {victim && revealRoleOnDeath && (
            <div>
              <span className={`badge ${victim.role === ROLES.MAFIA ? 'badge-mafia' : 'badge-civilian'}`}>
                {victim.name} was {victim.role === ROLES.MAFIA ? 'Mafia' : 'a Civilian'}
              </span>
            </div>
          )}

          <div className="divider" />

          <PlayerRoster
            players={players.map((p) => ({
              ...p,
              role: !p.alive && revealRoleOnDeath ? p.role : null,
            }))}
          />

          <button
            type="button"
            className="btn btn-primary btn-lg"
            onClick={() => {
              setRound((r) => r + 1);
              startNightPhase();
            }}
          >
            <Moon size={18} /> Begin Night {round + 1}
          </button>
        </div>
      </div>
    );
  }

  // GAME_OVER
  const mafiaWon = winnerInfo?.winner === ROLES.MAFIA;
  return (
    <div className="container container-narrow stack-lg">
      <div className="card stack-lg center" style={{ padding: '32px 24px' }}>
        <Trophy size={44} color={mafiaWon ? 'var(--mafia-text)' : 'var(--civilian-icon)'} style={{ margin: '0 auto' }} />
        <div>
          <span className={`badge ${mafiaWon ? 'badge-mafia' : 'badge-civilian'}`}>
            Game Over
          </span>
          <h1 style={{ margin: '10px 0 6px', fontSize: '2.1rem' }}>
            {mafiaWon ? 'Mafia Wins!' : 'Civilians Win!'}
          </h1>
          <p className="muted" style={{ margin: 0 }}>{winnerInfo?.reason}</p>
        </div>

        <PlayerRoster players={players} />

        {history.length > 0 && (
          <div className="card-subtle stack-sm" style={{ textAlign: 'left' }}>
            <strong className="small">Match Timeline</strong>
            {history.map((entry, idx) => (
              <div key={idx} className="small muted">
                <strong>R{entry.round} {entry.phase}:</strong> {entry.text}
              </div>
            ))}
          </div>
        )}

        <div className="row" style={{ justifyContent: 'center', flexWrap: 'wrap' }}>
          <button type="button" className="btn btn-primary btn-lg" onClick={() => startMatch(setupNames)}>
            <RotateCcw size={17} /> Play Again (Same Players)
          </button>
          <button type="button" className="btn btn-lg" onClick={() => setPhase(PHASES.LOBBY)}>
            Change Players / Settings
          </button>
        </div>
      </div>
    </div>
  );
}
