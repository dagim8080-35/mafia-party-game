import test from 'node:test';
import assert from 'node:assert/strict';

test('backgrounding or exiting pauses background music immediately and suspends AudioContext', async () => {
  const listeners = { window: {}, document: {} };
  const store = new Map();
  let createdAudio = null;
  let suspendCalls = 0;

  class FakeAudio {
    constructor(src) {
      this.src = src;
      this.loop = false;
      this.preload = '';
      this.volume = 0;
      this.paused = true;
      this.pauseCalls = 0;
      this.playCalls = 0;
      createdAudio = this;
    }
    addEventListener() {}
    play() {
      this.playCalls += 1;
      this.paused = false;
      return Promise.resolve();
    }
    pause() {
      this.pauseCalls += 1;
      this.paused = true;
    }
  }

  class FakeAudioContext {
    constructor() {
      this.state = 'running';
      this.currentTime = 0;
    }
    suspend() {
      suspendCalls += 1;
      this.state = 'suspended';
      return Promise.resolve();
    }
    resume() {
      this.state = 'running';
      return Promise.resolve();
    }
  }

  globalThis.localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
  };
  globalThis.Audio = FakeAudio;
  globalThis.document = {
    hidden: false,
    visibilityState: 'visible',
    addEventListener: (evt, fn) => {
      listeners.document[evt] = listeners.document[evt] || [];
      listeners.document[evt].push(fn);
    },
  };
  globalThis.window = {
    AudioContext: FakeAudioContext,
    addEventListener: (evt, fn) => {
      listeners.window[evt] = listeners.window[evt] || [];
      listeners.window[evt].push(fn);
    },
    removeEventListener: () => {},
  };

  const sound = await import(`../client/src/utils/sound.js?t=${Date.now()}`);
  sound.initAudioUnlock();

  // Simulate user interaction unlocking audio & starting background music
  listeners.window.pointerdown[0]();
  await Promise.resolve();

  assert.ok(createdAudio, 'Audio element should be created');
  assert.equal(createdAudio.paused, false);
  assert.equal(createdAudio.playCalls, 1);

  // Simulate exiting / backgrounding the app on phone
  sound.setAppActive(false);
  assert.equal(createdAudio.paused, true);
  assert.equal(createdAudio.volume, 0);
  assert.ok(createdAudio.pauseCalls >= 1);
  assert.equal(suspendCalls, 1);

  // Returning to the app resumes music if unmuted & enabled
  sound.setAppActive(true);
  await Promise.resolve();
  assert.equal(createdAudio.paused, false);
  assert.equal(createdAudio.playCalls, 2);

  // document visibilitychange -> hidden (browser tab switch / screen lock) also stops music immediately
  globalThis.document.hidden = true;
  globalThis.document.visibilityState = 'hidden';
  listeners.document.visibilitychange[0]();
  assert.equal(createdAudio.paused, true);
  assert.equal(createdAudio.volume, 0);

  // If user explicitly disables music, returning to foreground keeps it paused
  globalThis.document.hidden = false;
  globalThis.document.visibilityState = 'visible';
  sound.setMusicEnabled(false);
  listeners.document.visibilitychange[0]();
  assert.equal(createdAudio.paused, true);
  assert.equal(createdAudio.playCalls, 2);
});
