import React from 'react';
import { Crown, Skull, Check, WifiOff } from 'lucide-react';
import { ROLES } from '@shared/gameEngine.js';

const AVATAR_PALETTE = [
  '#be123c',
  '#0369a1',
  '#7c3aed',
  '#b45309',
  '#0f766e',
  '#4338ca',
  '#9333ea',
  '#047857',
];

function getAvatarColor(name) {
  let hash = 0;
  for (let i = 0; i < name.length; i += 1) {
    hash = (hash * 31 + name.charCodeAt(i)) >>> 0;
  }
  return AVATAR_PALETTE[hash % AVATAR_PALETTE.length];
}

function getInitials(name) {
  const parts = String(name || '?').trim().split(/\s+/);
  if (parts.length >= 2) {
    const first = Array.from(parts[0])[0] || '';
    const second = Array.from(parts[1])[0] || '';
    return `${first}${second}`.toUpperCase();
  }
  return Array.from(String(name || '?')).slice(0, 2).join('').toUpperCase();
}

export default function PlayerRoster({
  players,
  hostId = null,
  myPlayerId = null,
  selectedId = null,
  selectableFilter = null,
  onSelect = null,
  voteCounts = {},
  votersByTarget = {},
  showConnection = false,
  showReady = false,
  showDayVoted = false,
}) {
  return (
    <div className="roster-grid">
      {players.map((player) => {
        const isSelectable = typeof selectableFilter === 'function' ? selectableFilter(player) : false;
        const isSelected = selectedId === player.id;
        const voteCount = voteCounts[player.id] || 0;
        const voters = votersByTarget[player.id] || [];
        const TileTag = isSelectable ? 'button' : 'div';
        const avatarColor = getAvatarColor(player.name);

        return (
          <TileTag
            key={player.id}
            type={isSelectable ? 'button' : undefined}
            onClick={isSelectable && onSelect ? () => onSelect(player.id) : undefined}
            className={[
              'player-tile',
              !player.alive ? 'dead' : '',
              isSelected ? 'selected' : '',
            ]
              .filter(Boolean)
              .join(' ')}
          >
            <div className="row-between" style={{ marginBottom: 6 }}>
              <div className="row" style={{ gap: 8, minWidth: 0 }}>
                <span
                  className="player-avatar"
                  style={{ background: player.alive ? avatarColor : 'var(--avatar-dead-bg)' }}
                  aria-hidden="true"
                >
                  {getInitials(player.name)}
                </span>
                <span className="player-name">
                  {player.name}
                  {player.id === myPlayerId ? ' (You)' : ''}
                </span>
              </div>
              <div className="row" style={{ gap: 4, flexShrink: 0 }}>
                {hostId === player.id && (
                  <span title="Host">
                    <Crown size={14} color="var(--gold)" />
                  </span>
                )}
                {showConnection && !player.connected && (
                  <span title="Disconnected">
                    <WifiOff size={14} color="var(--mafia-text)" />
                  </span>
                )}
                {!player.alive && (
                  <span title="Eliminated">
                    <Skull size={14} color="var(--text-muted)" />
                  </span>
                )}
              </div>
            </div>

            <div className="row-wrap" style={{ gap: 6 }}>
              {!player.alive && <span className="badge badge-dead">Eliminated</span>}

              {player.role === ROLES.MAFIA && (
                <span className="badge badge-mafia">Mafia</span>
              )}
              {player.role === ROLES.CIVILIAN && (
                <span className="badge badge-civilian">Civilian</span>
              )}

              {showReady && player.readyNext && (
                <span className="badge badge-green">
                  <Check size={11} /> Ready
                </span>
              )}

              {showDayVoted && player.alive && player.hasVotedDay && (
                <span className="badge badge-gold">Voted</span>
              )}

              {voteCount > 0 && (
                <span className="badge badge-gold">
                  {voteCount} {voteCount === 1 ? 'vote' : 'votes'}
                </span>
              )}
            </div>

            {voters.length > 0 && (
              <div className="muted" style={{ fontSize: '0.73rem', marginTop: 6 }}>
                ← {voters.join(', ')}
              </div>
            )}
          </TileTag>
        );
      })}
    </div>
  );
}
