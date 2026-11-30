import React from 'react';
import { Eye, EyeOff, Shield, Skull } from 'lucide-react';
import { ROLES } from '@shared/gameEngine.js';
import { playFlipCue } from '../utils/sound.js';

export default function RoleCard({
  role,
  revealed,
  onToggleReveal,
  teammates = [],
  subtitle = 'Tap card to reveal or hide',
}) {
  const isMafia = role === ROLES.MAFIA;

  function handleToggle() {
    playFlipCue();
    onToggleReveal();
  }

  return (
    <div className="stack-sm" style={{ alignItems: 'center' }}>
      <div className="role-card-scene">
        <div
          className={`role-card-inner ${revealed ? 'flipped' : ''}`}
          onClick={handleToggle}
          role="button"
          tabIndex={0}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              handleToggle();
            }
          }}
          aria-label={revealed ? 'Hide secret role' : 'Reveal secret role'}
        >
          <div className="role-card-face role-card-front">
            <Eye size={34} color="var(--text-muted)" />
            <div className="font-display" style={{ fontSize: '1.2rem', fontWeight: 700 }}>
              SECRET DOSSIER
            </div>
            <p className="muted small" style={{ margin: 0 }}>
              {subtitle}
            </p>
          </div>

          <div
            className={`role-card-face role-card-back ${revealed ? (isMafia ? 'mafia' : 'civilian') : ''}`}
            aria-hidden={!revealed}
          >
            {revealed && (
              <>
                {isMafia ? (
                  <Skull size={38} color="#fda4af" />
                ) : (
                  <Shield size={38} color="#7dd3fc" />
                )}
                <div
                  className="font-display"
                  style={{
                    fontSize: '1.5rem',
                    fontWeight: 800,
                    color: isMafia ? '#fda4af' : '#bae6fd',
                  }}
                >
                  {isMafia ? 'MAFIA' : 'CIVILIAN'}
                </div>
                <p className="small" style={{ margin: 0, color: '#e2e8f0', lineHeight: 1.45 }}>
                  {isMafia
                    ? 'Blend in by day. Coordinate with fellow Mafia at night to eliminate Civilians.'
                    : 'Survive the night. Watch behavior carefully and vote out all Mafia by day.'}
                </p>
                {isMafia && teammates.length > 0 && (
                  <div className="badge badge-mafia" style={{ marginTop: 4 }}>
                    Allies: {teammates.map((t) => t.name).join(', ')}
                  </div>
                )}
              </>
            )}
          </div>
        </div>
      </div>

      <button type="button" className="btn btn-ghost btn-sm" onClick={handleToggle}>
        {revealed ? <EyeOff size={15} /> : <Eye size={15} />}
        {revealed ? 'Hide Role' : 'Reveal Role'}
      </button>
    </div>
  );
}
