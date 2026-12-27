import { AlertTriangle, Check, Loader2, Mic, MicOff, RotateCcw, Square, X } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { MAX_TEXT_LENGTH } from '@mirro/shared';
import { useCanvasStore } from '../canvas/canvasStore.js';
import { createSticky } from '../canvas/operations.js';
import { localOrigin } from '../canvas/origins.js';
import { screenToWorld } from '../canvas/viewport.js';
import Button from '../components/ui/Button.jsx';
import { ERRORS, PHASES, VoiceCapture, getRecognitionCtor } from './speech.js';

const MESSAGES = {
  [ERRORS.UNSUPPORTED]: { title: 'Voice notes are not available in this browser', body: 'Speech recognition is built into Chrome, Edge and Safari. Open this board there to dictate a note, or type the note with the Sticky tool.' },
  [ERRORS.DENIED]: { title: 'Microphone access was blocked', body: 'Allow the microphone for this site in the address bar (the lock or tune icon), then try again. Mirro never listens without your click.' },
  [ERRORS.NO_MIC]: { title: 'No microphone was found', body: 'Connect or enable a microphone, then try again.' },
  [ERRORS.NO_SPEECH]: { title: 'No speech was heard', body: 'Check that the right microphone is selected and speak after the red dot appears.' },
  [ERRORS.NETWORK]: { title: 'The speech service could not be reached', body: 'Speech recognition needs an internet connection in this browser. Check the connection and try again.' },
  [ERRORS.LANGUAGE]: { title: 'This language is not supported for dictation', body: 'Try another browser language, or type the note instead.' },
  [ERRORS.UNAVAILABLE]: { title: 'Speech recognition is not available right now', body: 'Try again in a moment, or type the note with the Sticky tool.' },
};

/**
 * Voice capture panel (Phase 10). Mounted only while it is open and only for people who may edit; unmounting (close, another board, sign-out,
 * lost edit role) aborts the recognition and releases the microphone. One confirmed transcript becomes exactly one sticky note at the centre of
 * what is visible, through the same createSticky operation and origin rules as a note made by hand (undo, redo, collaboration, the offline outbox).
 */
export default function VoicePanel({ doc, userId, canWrite, onClose, onCreated }) {
  const Recognition = useMemo(() => getRecognitionCtor(), []);
  const [cap, setCap] = useState(() => ({ phase: Recognition ? PHASES.READY : PHASES.ERROR, error: Recognition ? null : ERRORS.UNSUPPORTED, interim: '', finalText: '' }));
  const [stage, setStage] = useState('capture'); // capture | creating | success
  const [text, setText] = useState('');
  const controller = useRef(null);
  const createdOnce = useRef(false);
  const mounted = useRef(true);
  const count = useRef(0);
  const rootRef = useRef(null);
  const returnFocus = useRef(typeof document === 'undefined' ? null : document.activeElement);

  // The controller is created when the panel mounts and destroyed when it unmounts. React StrictMode runs mount, unmount, mount in development:
  // a destroyed controller is never reused, the second mount makes a new one.
  const fresh = useCallback(() => new VoiceCapture({ Recognition, onChange: (s) => mounted.current && setCap(s) }), [Recognition]);
  if (!controller.current) controller.current = fresh();
  const c = { start: () => controller.current.start(), stop: () => controller.current.stop(), cancel: () => controller.current.cancel() };

  useEffect(() => {
    mounted.current = true;
    if (controller.current.destroyed) controller.current = fresh();
    const opener = returnFocus.current;
    return () => { mounted.current = false; controller.current.destroy(); if (opener?.isConnected) opener.focus?.(); };
  }, [fresh]);

  // the recognised words become the editable transcript when listening ends
  useEffect(() => { if (cap.phase === PHASES.REVIEW) setText(cap.finalText); }, [cap.phase, cap.finalText]);
  // focus follows the state: the transcript when there is one, otherwise the main action
  useEffect(() => {
    const q = (id) => rootRef.current?.querySelector(`[data-testid="${id}"]`);
    if (stage === 'success') q('voice-another')?.focus();
    else if (cap.phase === PHASES.REVIEW) q('voice-transcript')?.focus();
    else if (cap.phase === PHASES.LISTENING) q('voice-stop')?.focus();
    else if (cap.phase === PHASES.ERROR) (q('voice-retry') ?? q('voice-cancel'))?.focus();
    else q('voice-start')?.focus();
  }, [cap.phase, stage]);
  // losing the edit role while the panel is open closes it (and with it the recognition)
  useEffect(() => { if (!canWrite) onClose(); }, [canWrite, onClose]);

  const close = () => { c.cancel(); onClose(); };
  const trimmed = text.trim();
  const tooLong = text.length > MAX_TEXT_LENGTH;
  const valid = trimmed.length > 0 && !tooLong;

  const create = () => {
    if (createdOnce.current || !valid || !canWrite || !doc) return; // a double click or a repeated callback creates nothing more
    createdOnce.current = true;
    setStage('creating');
    requestAnimationFrame(() => {
      if (!mounted.current) { createdOnce.current = false; return; }
      const st = useCanvasStore.getState();
      const centre = screenToWorld(st.viewport, { x: st.size.width / 2, y: st.size.height / 2 });
      const step = (count.current++ % 6) * 28; // successive notes do not hide each other
      const origin = localOrigin('create-voice-sticky');
      const id = createSticky(doc, { x: centre.x + step, y: centre.y + step }, { userId, origin, text: trimmed });
      st.select([id]);
      onCreated?.(id);
      setStage('success');
    });
  };
  const again = () => { createdOnce.current = false; setText(''); setStage('capture'); c.cancel(); c.start(); };
  const onKeyDown = (e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); } };

  const phase = stage === 'capture' ? cap.phase : stage;
  const msg = cap.phase === PHASES.ERROR ? MESSAGES[cap.error] ?? MESSAGES[ERRORS.UNAVAILABLE] : null;
  const unsupported = cap.error === ERRORS.UNSUPPORTED;

  return (
    <div
      ref={rootRef}
      role="dialog"
      aria-label="Voice note"
      aria-modal="false"
      data-testid="voice-panel"
      data-state={phase}
      onKeyDown={onKeyDown}
      className="absolute bottom-16 left-[4.5rem] right-3 z-20 rounded-2xl border border-slate-200 bg-white/95 p-4 shadow-xl backdrop-blur sm:bottom-4 sm:right-auto sm:w-96"
    >
      <div className="mb-3 flex items-center gap-2">
        <span className={`flex h-8 w-8 items-center justify-center rounded-full ${cap.phase === PHASES.LISTENING && stage === 'capture' ? 'bg-rose-100 text-rose-600' : 'bg-indigo-50 text-indigo-600'}`}>
          {unsupported || cap.error === ERRORS.DENIED ? <MicOff size={16} aria-hidden="true" /> : <Mic size={16} aria-hidden="true" />}
        </span>
        <h2 className="flex-1 text-sm font-semibold text-slate-900">Voice note</h2>
        <button type="button" aria-label="Close voice note" title="Close (Esc)" data-testid="voice-close" onClick={close} className="rounded-md p-1 text-slate-500 hover:bg-slate-100 focus-visible:outline-2 focus-visible:outline-indigo-600">
          <X size={16} aria-hidden="true" />
        </button>
      </div>

      <div aria-live="polite" className="min-h-[3.5rem]">
        {stage === 'capture' && cap.phase === PHASES.READY && (
          <p data-testid="voice-hint" className="text-sm text-slate-600">Press <strong>Start</strong>, then say what the note should say. You can edit the words before the note is created.</p>
        )}
        {stage === 'capture' && cap.phase === PHASES.REQUESTING && (
          <p data-testid="voice-requesting" className="flex items-center gap-2 text-sm text-slate-700"><Loader2 size={15} className="animate-spin" aria-hidden="true" /> Waiting for microphone permission. Choose Allow in your browser.</p>
        )}
        {stage === 'capture' && cap.phase === PHASES.LISTENING && (
          <div>
            <p className="flex items-center gap-2 text-sm font-medium text-rose-600" data-testid="voice-listening">
              <span className="relative flex h-2.5 w-2.5" aria-hidden="true"><span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-rose-400 opacity-75" /><span className="relative inline-flex h-2.5 w-2.5 rounded-full bg-rose-500" /></span>
              Listening…
            </p>
            <p data-testid="voice-interim" className="mt-2 max-h-24 overflow-y-auto rounded-lg bg-slate-50 px-3 py-2 text-sm text-slate-700">
              {cap.finalText}{cap.finalText && cap.interim ? ' ' : ''}<span className="text-slate-400">{cap.interim}</span>
              {!cap.finalText && !cap.interim && <span className="text-slate-400">Speak now…</span>}
            </p>
          </div>
        )}
        {stage === 'capture' && cap.phase === PHASES.REVIEW && (
          <div>
            <label htmlFor="voice-transcript" className="mb-1 block text-xs font-medium text-slate-600">Transcript (edit if needed)</label>
            <textarea
              id="voice-transcript"
              data-testid="voice-transcript"
              value={text}
              rows={4}
              onChange={(e) => setText(e.target.value)}
              aria-invalid={!valid}
              aria-describedby="voice-count"
              className="w-full resize-none rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus-visible:outline-2 focus-visible:outline-indigo-600"
            />
            <p id="voice-count" data-testid="voice-count" className={`mt-1 text-right text-[11px] ${tooLong ? 'text-rose-600' : 'text-slate-500'}`}>{text.length}/{MAX_TEXT_LENGTH}{!trimmed && ' · write something to create a note'}</p>
          </div>
        )}
        {stage === 'creating' && <p data-testid="voice-creating" className="flex items-center gap-2 text-sm text-slate-700"><Loader2 size={15} className="animate-spin" aria-hidden="true" /> Creating the sticky note…</p>}
        {stage === 'success' && <p data-testid="voice-success" className="flex items-center gap-2 text-sm font-medium text-emerald-700"><Check size={16} aria-hidden="true" /> Sticky note added to the middle of your view.</p>}
        {stage === 'capture' && msg && (
          <div role="alert" data-testid="voice-error" data-code={cap.error} className="flex gap-2 rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-900">
            <AlertTriangle size={16} className="mt-0.5 shrink-0" aria-hidden="true" />
            <div><p className="font-medium">{msg.title}</p><p className="mt-0.5 text-amber-800">{msg.body}</p></div>
          </div>
        )}
      </div>

      <div className="mt-3 flex flex-wrap items-center justify-end gap-2">
        {stage === 'capture' && cap.phase === PHASES.READY && <Button size="sm" data-testid="voice-start" onClick={() => c.start()}><Mic size={14} aria-hidden="true" /> Start</Button>}
        {stage === 'capture' && cap.phase === PHASES.REQUESTING && <Button size="sm" variant="secondary" data-testid="voice-cancel" onClick={() => c.cancel()}>Cancel</Button>}
        {stage === 'capture' && cap.phase === PHASES.LISTENING && (
          <>
            <Button size="sm" variant="ghost" data-testid="voice-cancel" onClick={() => c.cancel()}>Cancel</Button>
            <Button size="sm" variant="danger" data-testid="voice-stop" onClick={() => c.stop()}><Square size={12} aria-hidden="true" /> Stop</Button>
          </>
        )}
        {stage === 'capture' && cap.phase === PHASES.REVIEW && (
          <>
            <Button size="sm" variant="ghost" data-testid="voice-cancel" onClick={close}>Cancel</Button>
            <Button size="sm" variant="secondary" data-testid="voice-retry" onClick={() => { setText(''); c.cancel(); c.start(); }}><RotateCcw size={13} aria-hidden="true" /> Record again</Button>
            <Button size="sm" data-testid="voice-create" disabled={!valid} onClick={create}>Create sticky</Button>
          </>
        )}
        {stage === 'capture' && cap.phase === PHASES.ERROR && (
          <>
            <Button size="sm" variant="ghost" data-testid="voice-cancel" onClick={close}>{unsupported ? 'Close' : 'Cancel'}</Button>
            {!unsupported && <Button size="sm" data-testid="voice-retry" onClick={() => c.start()}><RotateCcw size={13} aria-hidden="true" /> Try again</Button>}
          </>
        )}
        {stage === 'success' && (
          <>
            <Button size="sm" variant="ghost" data-testid="voice-done" onClick={close}>Done</Button>
            <Button size="sm" data-testid="voice-another" onClick={again}><Mic size={14} aria-hidden="true" /> Add another</Button>
          </>
        )}
      </div>

      <p data-testid="voice-privacy" className="mt-3 border-t border-slate-100 pt-2 text-[11px] leading-snug text-slate-500">
        Speech recognition is done by your browser and may send your audio to the browser&apos;s vendor (for example Google in Chrome). Mirro does not record or store audio; only the note you confirm is saved on the board, where everyone with access can read it.
      </p>
    </div>
  );
}
