// A controlled SpeechRecognition for Playwright (installed with context.addInitScript). It simulates what a browser reports; it is not a microphone.
export const FAKE = () => {
  const make = () => {
    const sp = (window.__sp = { instances: [], created: 0 });
    class FakeSR {
      constructor() { this.started = 0; this.aborted = 0; this.stopped = 0; sp.instances.push(this); sp.created++; }
      start() { this.started++; this.onstart?.(); }
      stop() { this.stopped++; }
      abort() { this.aborted++; }
    }
    const last = () => sp.instances[sp.instances.length - 1];
    sp.audio = (i) => (i == null ? last() : sp.instances[i]).onaudiostart?.();
    sp.say = (parts, i, resultIndex = 0) => (i == null ? last() : sp.instances[i]).onresult?.({ resultIndex, results: parts.map(([t, f]) => Object.assign([{ transcript: t }], { isFinal: f })) });
    sp.fail = (error, i) => (i == null ? last() : sp.instances[i]).onerror?.({ error });
    sp.end = (i) => (i == null ? last() : sp.instances[i]).onend?.();
    Object.defineProperty(window, 'SpeechRecognition', { value: FakeSR, configurable: true });
    Object.defineProperty(window, 'webkitSpeechRecognition', { value: FakeSR, configurable: true });
  };
  make();
};
export const NONE = () => {
  Object.defineProperty(window, 'SpeechRecognition', { value: undefined, configurable: true });
  Object.defineProperty(window, 'webkitSpeechRecognition', { value: undefined, configurable: true });
};
