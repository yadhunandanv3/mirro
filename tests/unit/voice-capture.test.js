import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ERRORS, PHASES, VoiceCapture, errorCodeOf, getRecognitionCtor } from '../../client/src/voice/speech.js';

class Fake {
  static all = [];
  static throwOnStart = false;
  constructor() { this.started = 0; this.aborted = 0; this.stopped = 0; Fake.all.push(this); }
  start() { if (Fake.throwOnStart) throw new Error('InvalidStateError'); this.started++; this.onstart?.(); }
  stop() { this.stopped++; }
  abort() { this.aborted++; }
  // test helpers: what the browser would do
  audio() { this.onaudiostart?.(); }
  say(parts, resultIndex = 0) { this.onresult?.({ resultIndex, results: parts.map(([transcript, isFinal]) => Object.assign([{ transcript }], { isFinal })) }); }
  fail(error) { this.onerror?.({ error }); }
  end() { this.onend?.(); }
}
const make = (extra = {}) => { const states = []; const c = new VoiceCapture({ Recognition: Fake, lang: 'en-US', onChange: (s) => states.push(s.phase), ...extra }); return { c, states }; };
beforeEach(() => { Fake.all = []; Fake.throwOnStart = false; });

describe('feature detection', () => {
  it('finds SpeechRecognition or the webkit prefix, otherwise null', () => {
    expect(getRecognitionCtor({ SpeechRecognition: Fake })).toBe(Fake);
    expect(getRecognitionCtor({ webkitSpeechRecognition: Fake })).toBe(Fake);
    expect(getRecognitionCtor({})).toBeNull();
    expect(getRecognitionCtor(null)).toBeNull();
  });
  it('without support it is an error state from the start and start() does nothing', () => {
    const c = new VoiceCapture({ Recognition: null });
    expect(c.supported).toBe(false);
    expect(c.state).toMatchObject({ phase: PHASES.ERROR, error: ERRORS.UNSUPPORTED });
    expect(c.start()).toBe(false);
    c.cancel();
    expect(c.state.error).toBe(ERRORS.UNSUPPORTED);
  });
  it('maps browser error names to our codes', () => {
    expect(errorCodeOf('not-allowed')).toBe(ERRORS.DENIED);
    expect(errorCodeOf('service-not-allowed')).toBe(ERRORS.DENIED);
    expect(errorCodeOf('audio-capture')).toBe(ERRORS.NO_MIC);
    expect(errorCodeOf('no-speech')).toBe(ERRORS.NO_SPEECH);
    expect(errorCodeOf('network')).toBe(ERRORS.NETWORK);
    expect(errorCodeOf('language-not-supported')).toBe(ERRORS.LANGUAGE);
    expect(errorCodeOf('something-new')).toBe(ERRORS.UNAVAILABLE);
  });
});

describe('capture flow', () => {
  it('nothing starts by itself; start() asks, then listening begins when audio starts', () => {
    const { c } = make();
    expect(Fake.all).toHaveLength(0);
    expect(c.state.phase).toBe(PHASES.READY);
    c.start();
    expect(c.state.phase).toBe(PHASES.REQUESTING);
    Fake.all[0].audio();
    expect(c.state.phase).toBe(PHASES.LISTENING);
    expect(Fake.all[0]).toMatchObject({ lang: 'en-US', continuous: false, interimResults: true, maxAlternatives: 1 });
  });
  it('interim words are shown but only final words are kept; stop() ends in an editable transcript', () => {
    const { c } = make();
    c.start(); const r = Fake.all[0]; r.audio();
    r.say([['buy mi', false]]);
    expect(c.state).toMatchObject({ phase: PHASES.LISTENING, interim: 'buy mi', finalText: '' });
    r.say([['buy milk', true], [' and eg', false]]);
    expect(c.state).toMatchObject({ finalText: 'buy milk', interim: ' and eg' });
    c.stop();
    expect(r.stopped).toBe(1);
    r.say([['buy milk', true], [' and eggs', true]], 1);
    r.end();
    expect(c.state.phase).toBe(PHASES.REVIEW);
    expect(c.state.finalText).toBe('buy milk and eggs');
    expect(c.state.interim).toBe('');
  });
  it('the same final result delivered twice does not duplicate words', () => {
    const { c } = make(); c.start(); const r = Fake.all[0]; r.audio();
    r.say([['hello world', true]]); r.say([['hello world', true]]); r.say([['hello world', true]], 0, 0);
    expect(c.state.finalText).toBe('hello world');
  });
  it('a recognition that ends on its own with words goes to review; interim words are kept as text when it ends', () => {
    const { c } = make();
    c.start(); const r = Fake.all[0]; r.audio(); r.say([['hello team', false]]); r.end();
    expect(c.state).toMatchObject({ phase: PHASES.REVIEW, finalText: 'hello team' });
  });
  it('it never restarts by itself after the end, and a second start() while running is ignored', () => {
    const { c } = make();
    expect(c.start()).toBe(true);
    expect(c.start()).toBe(false); // requesting
    Fake.all[0].audio();
    expect(c.start()).toBe(false); // listening
    Fake.all[0].say([['x', true]]); Fake.all[0].end();
    expect(Fake.all).toHaveLength(1);
    expect(c.start()).toBe(true); // an explicit new attempt is allowed once it is not running
    expect(Fake.all).toHaveLength(2);
    expect(Fake.all[0].aborted).toBeGreaterThanOrEqual(1); // the earlier object was released
  });
  it('stop() while still waiting for the microphone cancels; stop() while listening with nothing heard ends as "no speech"', () => {
    const a = make(); a.c.start(); a.c.stop();
    expect(a.c.state.phase).toBe(PHASES.READY);
    expect(Fake.all[0].aborted).toBe(1);
    const b = make(); b.c.start(); const r = Fake.all[1]; r.audio(); b.c.stop(); r.end();
    expect(b.c.state).toMatchObject({ phase: PHASES.ERROR, error: ERRORS.NO_SPEECH });
  });
  it('stop() on a browser that never reports the end still finishes (safety timer)', () => {
    vi.useFakeTimers();
    try {
      const { c } = make();
      c.start(); Fake.all[0].audio(); Fake.all[0].say([['kept words', true]]); c.stop();
      expect(c.state.phase).toBe(PHASES.LISTENING);
      vi.advanceTimersByTime(2600);
      expect(c.state).toMatchObject({ phase: PHASES.REVIEW, finalText: 'kept words' });
    } finally { vi.useRealTimers(); }
  });
});

describe('errors', () => {
  it.each([['not-allowed', ERRORS.DENIED], ['audio-capture', ERRORS.NO_MIC], ['network', ERRORS.NETWORK], ['service-not-allowed', ERRORS.DENIED], ['language-not-supported', ERRORS.LANGUAGE], ['weird', ERRORS.UNAVAILABLE]])('%s -> %s, the microphone is released and nothing restarts', (browser, code) => {
    const { c } = make();
    c.start(); Fake.all[0].fail(browser);
    expect(c.state).toMatchObject({ phase: PHASES.ERROR, error: code });
    expect(Fake.all[0].aborted).toBe(1);
    Fake.all[0].end();
    expect(c.state.phase).toBe(PHASES.ERROR);
    expect(Fake.all).toHaveLength(1);
  });
  it('no speech at all is an error; no speech after some words keeps the words', () => {
    const a = make(); a.c.start(); Fake.all[0].audio(); Fake.all[0].fail('no-speech'); Fake.all[0].end();
    expect(a.c.state).toMatchObject({ phase: PHASES.ERROR, error: ERRORS.NO_SPEECH });
    const b = make(); b.c.start(); const r = Fake.all[1]; r.audio(); r.say([['some words', true]]); r.fail('no-speech');
    expect(b.c.state).toMatchObject({ phase: PHASES.REVIEW, finalText: 'some words' });
  });
  it('an empty or whitespace-only result is "no speech", never a review', () => {
    const { c } = make(); c.start(); const r = Fake.all[0]; r.audio(); r.say([['   ', true]]); r.end();
    expect(c.state).toMatchObject({ phase: PHASES.ERROR, error: ERRORS.NO_SPEECH });
  });
  it('an "aborted" error that we asked for is not shown; a recognition that throws on start() is "unavailable"', () => {
    const { c } = make(); c.start(); const r = Fake.all[0]; r.audio(); r.say([['x', true]]); r.fail('aborted');
    expect(c.state.phase).toBe(PHASES.LISTENING);
    Fake.throwOnStart = true;
    const d = make(); expect(d.c.start()).toBe(false);
    expect(d.c.state).toMatchObject({ phase: PHASES.ERROR, error: ERRORS.UNAVAILABLE });
  });
});

describe('leaving the feature and late callbacks', () => {
  it('cancel() aborts, clears everything and ignores the late events of that attempt', () => {
    const { c, states } = make(); c.start(); const r = Fake.all[0]; r.audio(); r.say([['secret words', true]]);
    c.cancel();
    expect(r.aborted).toBe(1);
    expect(c.state).toMatchObject({ phase: PHASES.READY, finalText: '', interim: '' });
    const n = states.length;
    r.say([['late words', true]]); r.fail('network'); r.end(); r.audio();
    expect(states).toHaveLength(n);
    expect(c.state.finalText).toBe('');
  });
  it('destroy() (panel closed, board switched, signed out, role lost) aborts and never calls back again', () => {
    const { c, states } = make(); c.start(); const r = Fake.all[0]; r.audio();
    c.destroy();
    expect(r.aborted).toBe(1);
    const n = states.length;
    r.say([['late', true]]); r.end();
    expect(states).toHaveLength(n);
    expect(c.start()).toBe(false);
    expect(Fake.all).toHaveLength(1);
  });
  it('callbacks of an earlier attempt cannot touch a newer one', () => {
    const { c } = make(); c.start(); const old = Fake.all[0]; old.audio(); old.say([['x', true]]); old.end(); // review
    expect(c.state.phase).toBe(PHASES.REVIEW);
    c.start(); const fresh = Fake.all[1]; fresh.audio();
    old.say([['LATE FROM OLD', true]]); old.end(); old.fail('network');
    expect(c.state).toMatchObject({ phase: PHASES.LISTENING, finalText: '', interim: '' });
  });
});
