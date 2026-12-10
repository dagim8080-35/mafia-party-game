/**
 * Web Audio API sound effects.
 * Zero external hosts, CSP-safe ('self').
 */

const MUTE_KEY = 'mafia_sound_muted';
const LEGACY_MUSIC_KEY = 'mafia_music_enabled';

let audioCtx = null;
let unlockWired = false;
let appActive = typeof document === 'undefined' ? true : document.visibilityState === 'visible';

function getCtx() {
  if (typeof window === 'undefined') return null;
  const AudioContextClass = window.AudioContext || window.webkitAudioContext;
  if (!AudioContextClass) return null;
  if (!audioCtx) {
    audioCtx = new AudioContextClass();
  }
  return audioCtx;
}

export function isSoundMuted() {
  try {
    return localStorage.getItem(MUTE_KEY) === 'true';
  } catch {
    return false;
  }
}

export function setSoundMuted(muted) {
  try {
    localStorage.setItem(MUTE_KEY, muted ? 'true' : 'false');
  } catch {
    // ignore storage errors
  }
  if (muted) {
    suspendAudioContext();
  }
}

function suspendAudioContext() {
  if (audioCtx && audioCtx.state === 'running') {
    try {
      audioCtx.suspend().catch(() => {});
    } catch {
      // ignore
    }
  }
}

export function setAppActive(active) {
  const nextActive = Boolean(active);
  appActive = nextActive;
  if (!nextActive) {
    suspendAudioContext();
  }
}

export function initAudioUnlock() {
  if (typeof window === 'undefined' || unlockWired) return;
  unlockWired = true;
  appActive = typeof document === 'undefined' ? true : !document.hidden;

  try {
    localStorage.removeItem?.(LEGACY_MUSIC_KEY);
  } catch {
    // ignore storage errors
  }

  const unlock = () => {
    const ctx = getCtx();
    const onUnlocked = () => {
      window.removeEventListener('pointerdown', unlock);
      window.removeEventListener('keydown', unlock);
    };

    if (ctx && ctx.state === 'suspended') {
      ctx.resume().then(onUnlocked).catch(onUnlocked);
    } else {
      onUnlocked();
    }
  };

  window.addEventListener('pointerdown', unlock, { passive: true });
  window.addEventListener('keydown', unlock, { passive: true });

  window.__mafiaAppLifecycle = {
    pause: () => setAppActive(false),
    resume: () => {
      if (typeof document === 'undefined' || !document.hidden) {
        setAppActive(true);
      }
    },
  };

  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', () => {
      setAppActive(!document.hidden);
    });
    document.addEventListener('freeze', () => setAppActive(false));
  }
  window.addEventListener('pagehide', () => setAppActive(false));
  window.addEventListener('beforeunload', () => setAppActive(false));
  window.addEventListener('pageshow', () => {
    if (typeof document === 'undefined' || !document.hidden) {
      setAppActive(true);
    }
  });
}

function scheduleTone(ctx, freq, durationSec, type, volume, delaySec, dest = null) {
  const start = ctx.currentTime + delaySec;
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.type = type;
  osc.frequency.setValueAtTime(freq, start);

  gain.gain.setValueAtTime(0.0001, start);
  gain.gain.exponentialRampToValueAtTime(volume, start + 0.02);
  gain.gain.exponentialRampToValueAtTime(0.0001, start + durationSec);

  osc.connect(gain);
  gain.connect(dest || ctx.destination);
  osc.start(start);
  osc.stop(start + durationSec + 0.02);
}

function playTone(freq, durationSec, type = 'sine', volume = 0.2, delaySec = 0) {
  if (!appActive || isSoundMuted()) return;
  const ctx = getCtx();
  if (!ctx) return;

  if (ctx.state === 'suspended') {
    ctx.resume()
      .then(() => scheduleTone(ctx, freq, durationSec, type, volume, delaySec))
      .catch(() => {});
  } else {
    scheduleTone(ctx, freq, durationSec, type, volume, delaySec);
  }
}

export function playFlipCue() {
  playTone(392, 0.14, 'triangle', 0.18, 0);
  playTone(523.25, 0.16, 'sine', 0.16, 0.06);
}

export function playNightCue() {
  playTone(220, 0.4, 'sine', 0.22, 0);
  playTone(261.63, 0.5, 'triangle', 0.16, 0.14);
}

export function playDawnCue() {
  playTone(440, 0.3, 'sine', 0.2, 0);
  playTone(554.37, 0.4, 'sine', 0.22, 0.12);
}

export function playVoteCue() {
  playTone(587.33, 0.16, 'triangle', 0.2, 0);
}

export function playVictoryCue(isMafia) {
  if (isMafia) {
    playTone(196, 0.35, 'sawtooth', 0.12, 0);
    playTone(233.08, 0.4, 'sawtooth', 0.12, 0.16);
    playTone(293.66, 0.6, 'triangle', 0.2, 0.32);
  } else {
    playTone(523.25, 0.24, 'triangle', 0.2, 0);
    playTone(659.25, 0.24, 'triangle', 0.2, 0.12);
    playTone(783.99, 0.5, 'sine', 0.24, 0.24);
  }
}
