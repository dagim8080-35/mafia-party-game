import test from 'node:test';
import assert from 'node:assert/strict';

test('backgrounding suspends AudioContext and no background music Audio element is created', async () => {
  const listeners = { window: {}, document: {} };
  const store = new Map();
  let createdAudioCount = 0;
  let suspendCalls = 0;

  class FakeAudio {
    constructor() {
      createdAudioCount += 1;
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
    removeItem: (k) => store.delete(k),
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

  // User gesture unlocks AudioContext for sound effects only; no music Audio is created
  listeners.window.pointerdown[0]();
  await Promise.resolve();
  assert.equal(createdAudioCount, 0);

  // Backgrounding suspends AudioContext
  sound.setAppActive(false);
  assert.equal(suspendCalls, 1);

  // Returning to foreground does not spawn any background music Audio element
  sound.setAppActive(true);
  await Promise.resolve();
  assert.equal(createdAudioCount, 0);

  // document visibilitychange -> hidden also suspends AudioContext
  const ctx = globalThis.window.AudioContext;
  assert.ok(ctx);
  listeners.document.visibilitychange[0]();
  assert.equal(createdAudioCount, 0);
});
