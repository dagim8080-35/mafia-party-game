/**
 * Web Audio API sound effects + streaming custom background music with synth fallback.
 * Zero external hosts, CSP-safe ('self').
 */

const MUTE_KEY = 'mafia_sound_muted';
const MUSIC_KEY = 'mafia_music_enabled';
const BGM_URL = '/audio/The-Godfather-Inspired-Mafia-Music-for-Gentlemen.m4a';

let audioCtx = null;
let unlockWired = false;
let audioUnlocked = false;
let appActive = typeof document === 'undefined' ? true : document.visibilityState === 'visible';

let bgmAudio = null;
let bgmFadeTimer = null;
let bgmPlaying = false;
let musicMood = 'default'; // 'default' | 'day' | 'night'

// Synth waltz fallback state (used only if BGM file fails to load)
let synthTimer = null;
let synthMasterGain = null;
let synthFilter = null;
let synthStep = 0;

const WALTZ_BARS = [
  { bass: 73.42, chord: [146.83, 174.61, 220.0] },
  { bass: 110.0, chord: [146.83, 174.61, 220.0] },
  { bass: 98.0, chord: [146.83, 196.0, 233.08] },
  { bass: 73.42, chord: [146.83, 196.0, 233.08] },
  { bass: 58.27, chord: [116.54, 174.61, 220.0] },
  { bass: 55.0, chord: [138.59, 164.81, 220.0] },
  { bass: 73.42, chord: [146.83, 174.61, 220.0] },
  { bass: 55.0, chord: [138.59, 196.0, 220.0] },
];

function getCtx() {
  if (typeof window === 'undefined') return null;
  const AudioContextClass = window.AudioContext || window.webkitAudioContext;
  if (!AudioContextClass) return null;
  if (!audioCtx) {
    audioCtx = new AudioContextClass();
  }
  return audioCtx;
}

function getTargetBgmVolume() {
  return musicMood === 'night' ? 0.22 : 0.35;
}

function getBgmAudio() {
  if (typeof window === 'undefined' || typeof Audio === 'undefined') return null;
  if (!bgmAudio) {
    bgmAudio = new Audio(BGM_URL);
    bgmAudio.loop = true;
    bgmAudio.preload = 'metadata';
    bgmAudio.volume = 0;
    bgmAudio.addEventListener('error', () => {
      if (bgmPlaying && !isSoundMuted() && isMusicEnabled()) {
        startSynthFallback();
      }
    });
  }
  return bgmAudio;
}

function clearBgmFade() {
  if (bgmFadeTimer) {
    clearInterval(bgmFadeTimer);
    bgmFadeTimer = null;
  }
}

function fadeBgmVolume(audio, targetVol, onDone = null) {
  clearBgmFade();
  const steps = 12;
  const startVol = audio.volume;
  let step = 0;
  bgmFadeTimer = setInterval(() => {
    step += 1;
    const t = step / steps;
    audio.volume = Math.max(0, Math.min(1, startVol + (targetVol - startVol) * t));
    if (step >= steps) {
      clearBgmFade();
      onDone?.();
    }
  }, 40);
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
    stopBackgroundMusic();
  } else if (isMusicEnabled()) {
    audioUnlocked = true;
    startBackgroundMusic();
  }
}

export function isMusicEnabled() {
  try {
    return localStorage.getItem(MUSIC_KEY) !== 'false';
  } catch {
    return true;
  }
}

export function setMusicEnabled(enabled) {
  try {
    localStorage.setItem(MUSIC_KEY, enabled ? 'true' : 'false');
  } catch {
    // ignore storage errors
  }
  if (!enabled) {
    stopBackgroundMusic();
  } else if (!isSoundMuted()) {
    audioUnlocked = true;
    startBackgroundMusic();
  }
}

export function setMusicMood(mood) {
  musicMood = mood || 'default';
  if (bgmAudio && bgmPlaying && !isSoundMuted() && isMusicEnabled()) {
    fadeBgmVolume(bgmAudio, getTargetBgmVolume());
  }
  if (synthFilter && audioCtx) {
    const cutoff = musicMood === 'night' ? 760 : 1450;
    synthFilter.frequency.setTargetAtTime(cutoff, audioCtx.currentTime, 0.35);
  }
}

function startSynthFallback() {
  if (synthTimer || isSoundMuted() || !isMusicEnabled()) return;
  const ctx = getCtx();
  if (!ctx) return;

  const begin = () => {
    if (synthTimer || isSoundMuted() || !isMusicEnabled()) return;
    const filter = ctx.createBiquadFilter();
    filter.type = 'lowpass';
    filter.frequency.setValueAtTime(musicMood === 'night' ? 760 : 1450, ctx.currentTime);

    const master = ctx.createGain();
    master.gain.setValueAtTime(0.0001, ctx.currentTime);
    master.gain.linearRampToValueAtTime(0.28, ctx.currentTime + 0.6);

    filter.connect(master);
    master.connect(ctx.destination);
    synthFilter = filter;
    synthMasterGain = master;
    synthStep = 0;

    const tick = () => {
      if (!audioCtx || !synthFilter || audioCtx.state !== 'running') return;
      const step = synthStep % 48;
      const bar = WALTZ_BARS[Math.floor(step / 6)];
      const subBeat = step % 6;
      if (subBeat === 0) {
        scheduleTone(audioCtx, bar.bass, 0.72, 'triangle', 0.22, 0, synthFilter);
      } else if (subBeat === 2 || subBeat === 4) {
        bar.chord.forEach((f) => scheduleTone(audioCtx, f, 0.32, 'sine', 0.05, 0, synthFilter));
      }
      synthStep = (synthStep + 1) % 48;
    };
    tick();
    synthTimer = setInterval(tick, 380);
  };

  if (ctx.state === 'suspended') {
    ctx.resume().then(begin).catch(() => {});
  } else {
    begin();
  }
}

function stopSynthFallback() {
  if (synthTimer) {
    clearInterval(synthTimer);
    synthTimer = null;
  }
  const masterToDispose = synthMasterGain;
  const filterToDispose = synthFilter;
  synthMasterGain = null;
  synthFilter = null;
  if (masterToDispose && audioCtx) {
    setTimeout(() => {
      try {
        filterToDispose?.disconnect();
        masterToDispose.disconnect();
      } catch {
        // ignore
      }
    }, 100);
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
  if (!nextActive) {
    appActive = false;
    stopBackgroundMusic({ immediate: true });
    suspendAudioContext();
    return;
  }

  appActive = true;
  if (audioUnlocked && !isSoundMuted() && isMusicEnabled()) {
    startBackgroundMusic();
  }
}

export function startBackgroundMusic() {
  if (!appActive || isSoundMuted() || !isMusicEnabled()) return;
  const audio = getBgmAudio();
  if (!audio) {
    startSynthFallback();
    return;
  }

  bgmPlaying = true;
  if (audio.paused) {
    audio.volume = 0;
    const playPromise = audio.play();
    if (playPromise && typeof playPromise.then === 'function') {
      playPromise
        .then(() => {
          if (bgmPlaying && appActive && !isSoundMuted() && isMusicEnabled()) {
            audioUnlocked = true;
            fadeBgmVolume(audio, getTargetBgmVolume());
          } else {
            audio.volume = 0;
            audio.pause();
          }
        })
        .catch(() => {
          // Autoplay blocked before gesture; initAudioUnlock will trigger on next click
        });
    } else {
      audioUnlocked = true;
      fadeBgmVolume(audio, getTargetBgmVolume());
    }
  } else {
    fadeBgmVolume(audio, getTargetBgmVolume());
  }
}

export function stopBackgroundMusic({ immediate = false } = {}) {
  bgmPlaying = false;
  stopSynthFallback();
  if (!bgmAudio) {
    clearBgmFade();
    return;
  }

  const audio = bgmAudio;
  if (immediate) {
    clearBgmFade();
    audio.volume = 0;
    if (!audio.paused) {
      audio.pause();
    }
    return;
  }

  if (!audio.paused) {
    fadeBgmVolume(audio, 0, () => {
      if (!bgmPlaying) {
        audio.pause();
      }
    });
  } else {
    clearBgmFade();
  }
}

export function initAudioUnlock() {
  if (typeof window === 'undefined' || unlockWired) return;
  unlockWired = true;
  appActive = typeof document === 'undefined' ? true : !document.hidden;

  const unlock = () => {
    audioUnlocked = true;
    const ctx = getCtx();
    const onUnlocked = () => {
      if (appActive && !isSoundMuted() && isMusicEnabled()) {
        startBackgroundMusic();
      }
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
