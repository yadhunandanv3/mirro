/**
 * Voice capture (Phase 10): a small, framework-free controller around the browser's SpeechRecognition API.
 *
 * Rules it enforces (each has a test in tests/unit/voice-capture.test.js):
 *  - nothing starts without an explicit call to start(); recognition is NEVER restarted by itself (a new attempt is always a new start());
 *  - one recognition object per attempt; every callback carries the attempt number, so a late callback of an earlier, cancelled or destroyed
 *    attempt changes nothing;
 *  - interim results are shown, never acted on; the transcript only becomes a note when the person confirms it (that is the panel's job);
 *  - cancel() and destroy() abort the recognition (which releases the microphone) and silence the controller;
 *  - nothing is stored: the text lives in this object and in the panel until the note is created or the panel closes.
 * Whether audio leaves the device is decided by the browser (Chrome and Edge send it to their vendor's recognition service); the panel says so.
 */

/** The browser's SpeechRecognition constructor, or null when the browser has none. */
export function getRecognitionCtor(win = globalThis) {
  return win?.SpeechRecognition ?? win?.webkitSpeechRecognition ?? null;
}

export const PHASES = Object.freeze({ READY: 'ready', REQUESTING: 'requesting', LISTENING: 'listening', REVIEW: 'review', ERROR: 'error' });

/** Error codes shown to the person (never raw browser strings). */
export const ERRORS = Object.freeze({
  UNSUPPORTED: 'unsupported',
  DENIED: 'denied',
  NO_MIC: 'no-mic',
  NO_SPEECH: 'no-speech',
  NETWORK: 'network',
  LANGUAGE: 'language',
  UNAVAILABLE: 'unavailable',
});

const MAP = {
  'not-allowed': ERRORS.DENIED,
  'service-not-allowed': ERRORS.DENIED,
  'audio-capture': ERRORS.NO_MIC,
  'no-speech': ERRORS.NO_SPEECH,
  network: ERRORS.NETWORK,
  'language-not-supported': ERRORS.LANGUAGE,
};
export const errorCodeOf = (browserError) => MAP[browserError] ?? ERRORS.UNAVAILABLE;

export class VoiceCapture {
  /**
   * @param {object} o
   * @param {Function|null} o.Recognition  SpeechRecognition constructor (null: unsupported)
   * @param {string} [o.lang]
   * @param {(state: object) => void} [o.onChange]  called after every state change with a snapshot
   */
  constructor({ Recognition = getRecognitionCtor(), lang = globalThis.navigator?.language || 'en-US', onChange = () => {} } = {}) {
    this.Recognition = Recognition;
    this.lang = lang;
    this.onChange = onChange;
    this.attempt = 0;
    this.rec = null;
    this.destroyed = false;
    this.state = { phase: Recognition ? PHASES.READY : PHASES.ERROR, error: Recognition ? null : ERRORS.UNSUPPORTED, interim: '', finalText: '' };
  }

  get supported() { return Boolean(this.Recognition); }
  get busy() { return this.state.phase === PHASES.REQUESTING || this.state.phase === PHASES.LISTENING; }

  _set(patch) {
    if (this.destroyed) return;
    this.state = { ...this.state, ...patch };
    this.onChange(this.state);
  }

  /** Explicit user action. Ignored while an attempt is already running (a double click or a repeated call starts nothing). */
  start() {
    if (this.destroyed || !this.Recognition || this.busy) return false;
    this._release(); // anything left over from an earlier attempt is aborted first
    const id = ++this.attempt;
    let rec;
    try {
      rec = new this.Recognition();
      rec.lang = this.lang;
      rec.continuous = false; // one utterance; the person starts again on purpose
      rec.interimResults = true;
      rec.maxAlternatives = 1;
    } catch {
      this._set({ phase: PHASES.ERROR, error: ERRORS.UNAVAILABLE, interim: '', finalText: '' });
      return false;
    }
    const live = () => !this.destroyed && id === this.attempt && this.rec === rec;
    rec.onstart = () => { if (live() && this.state.phase === PHASES.REQUESTING) this._set({}); };
    rec.onaudiostart = () => { if (live() && this.state.phase === PHASES.REQUESTING) this._set({ phase: PHASES.LISTENING }); };
    rec.onresult = (ev) => {
      if (!live()) return;
      // Rebuilt from the whole results list on every event (not appended): a browser that re-sends a result, or whose resultIndex differs, cannot duplicate words.
      let fin = '';
      let interim = '';
      for (let i = 0; i < ev.results.length; i++) {
        const r = ev.results[i];
        const t = r?.[0]?.transcript ?? '';
        if (r.isFinal) fin = `${fin}${fin && !/\s$/.test(fin) && !/^\s/.test(t) ? ' ' : ''}${t}`;
        else interim += t;
      }
      this._set({ phase: PHASES.LISTENING, finalText: fin, interim });
    };
    rec.onerror = (ev) => {
      if (!live()) return;
      const code = errorCodeOf(ev?.error);
      if (ev?.error === 'aborted') return; // we asked for it
      const text = `${this.state.finalText} ${this.state.interim}`.trim();
      // "no speech" after some words were heard keeps the words; any other failure is shown as an error
      if (code === ERRORS.NO_SPEECH && text) return this._finish();
      this._release();
      this._set({ phase: PHASES.ERROR, error: code, interim: '' });
    };
    rec.onend = () => {
      if (!live()) return;
      this._finish();
    };
    this.rec = rec;
    this._set({ phase: PHASES.REQUESTING, error: null, interim: '', finalText: '' });
    try {
      rec.start();
    } catch {
      this._release();
      this._set({ phase: PHASES.ERROR, error: ERRORS.UNAVAILABLE });
      return false;
    }
    return true;
  }

  _finish() {
    if (this.state.phase === PHASES.ERROR || this.state.phase === PHASES.REVIEW) return;
    const text = `${this.state.finalText} ${this.state.interim}`.replace(/\s+/g, ' ').trim();
    this._release();
    if (text) this._set({ phase: PHASES.REVIEW, finalText: text, interim: '' });
    else this._set({ phase: PHASES.ERROR, error: ERRORS.NO_SPEECH, interim: '' });
  }

  /** Stop listening and keep what was heard (the final results arrive, then the transcript becomes editable). */
  stop() {
    if (this.destroyed || !this.busy || !this.rec) return;
    if (this.state.phase === PHASES.REQUESTING && !this.state.finalText && !this.state.interim) return this.cancel(); // nothing heard yet
    const id = this.attempt;
    try { this.rec.stop(); } catch { return this._finish(); }
    setTimeout(() => { if (!this.destroyed && id === this.attempt && this.busy) this._finish(); }, 2500); // a browser that never reports the end must not leave the panel waiting
  }

  /** Abort without keeping anything; back to Ready. */
  cancel() {
    if (this.destroyed) return;
    this._release();
    this._set({ phase: this.Recognition ? PHASES.READY : PHASES.ERROR, error: this.Recognition ? null : ERRORS.UNSUPPORTED, interim: '', finalText: '' });
  }

  /** Leaving the feature (panel closed, board changed, signed out, role lost): abort, release the microphone, never call back again. */
  destroy() {
    this._release();
    this.destroyed = true;
  }

  _release() {
    const rec = this.rec;
    this.rec = null;
    this.attempt++; // late callbacks of this attempt now fail the `live()` test
    if (rec) {
      rec.onstart = rec.onaudiostart = rec.onresult = rec.onerror = rec.onend = null;
      try { rec.abort(); } catch { /* already stopped */ }
    }
  }
}
