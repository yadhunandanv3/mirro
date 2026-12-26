import { useEffect, useRef } from 'react';
import { diffText } from '@mirro/shared/doc';
import { localOrigin } from '../realtime/origins.js';

const TYPING_PAUSE_MS = 1200; // a pause this long ends the undo step, so undo reverts a burst of typing, not the whole session
import { useCanvasStore } from './canvasStore.js';
import { useObject } from './hooks.js';
import { FONT, LINE_HEIGHT, PADDING, defaultFontSize } from './ObjectNode.jsx';
import { setObjectText } from './operations.js';

/** The accessible name of the editor says what is being edited (a text object is not a sticky note). */
const EDITOR_LABEL = { sticky: 'Sticky note text', text: 'Text content', rect: 'Rectangle label', ellipse: 'Ellipse label', frame: 'Frame title' };

/** Where an old caret/selection offset lands after another person replaced `remove` characters at `index` with `insertLen`. */
export function mapOffset(pos, { index, remove, insert }) {
  if (pos <= index) return pos;
  if (pos >= index + remove) return pos + insert.length - remove;
  return index + insert.length;
}

/**
 * The HTML text box over a sticky note or rectangle. It sits at the object's world position transformed by the current
 * pan and zoom, so it stays aligned while the canvas moves. Typing is written to Y.Text as a minimal character diff (so
 * concurrent typing by others survives); text that arrives from other people is merged into the box without moving the caret.
 */
export default function TextEditorOverlay({ id, view, doc, viewport }) {
  const o = useObject(view, id);
  const ref = useRef(null);
  const editGroup = useCanvasStore((s) => s.editGroup);
  const typing = useRef({ origin: null, at: 0 });
  // Typing right after creating an object shares the creation's undo group; later bursts of typing each get their own.
  const originFor = () => {
    const now = Date.now();
    const t = typing.current;
    if (!t.origin) t.origin = editGroup ? localOrigin('create', editGroup) : localOrigin('edit-text');
    else if (now - t.at > TYPING_PAUSE_MS) t.origin = localOrigin('edit-text');
    t.at = now;
    return t.origin;
  };
  const stop = useCanvasStore((s) => s.stopEditing);
  const exists = Boolean(o);

  useEffect(() => {
    const el = ref.current;
    if (!el) return undefined;
    el.value = view.get(id)?.text ?? '';
    el.focus();
    if (view.get(id)?.type === 'frame') el.select(); // typing replaces the old title
    else el.setSelectionRange(el.value.length, el.value.length);
    return view.subscribeObject(id, () => {
      const current = view.get(id);
      if (!current) return stop(); // deleted by someone else while editing
      if (current.text === el.value) return; // our own keystroke coming back
      const d = diffText(el.value, current.text);
      const start = mapOffset(el.selectionStart, d);
      const end = mapOffset(el.selectionEnd, d);
      el.value = current.text;
      el.setSelectionRange(start, end);
    });
  }, [id, view, stop, exists]);

  if (!o) return null;
  const s = viewport.scale;
  if (o.type === 'frame') {
    // a frame's title is one line above its top edge
    return (
      <input
        ref={ref}
        data-testid="text-editor"
        aria-label="Frame title"
        spellCheck={false}
        maxLength={120}
        onChange={(e) => setObjectText(doc, id, e.target.value, originFor())}
        onBlur={() => stop()}
        onKeyDown={(e) => {
          if (e.key === 'Escape' || e.key === 'Enter') {
            e.preventDefault();
            stop();
          }
          e.stopPropagation();
        }}
        onMouseDown={(e) => e.stopPropagation()}
        className="absolute z-20 rounded-md border-0 bg-white/90 px-1 font-bold outline-2 outline-offset-1 outline-indigo-600"
        style={{ left: viewport.x + o.x * s, top: viewport.y + (o.y - 26) * s, width: Math.max(o.w * s, 120), height: 24 * s + 4, fontFamily: FONT, fontSize: Math.max(12, 15 * s), color: '#475569' }}
      />
    );
  }
  const isRect = o.type === 'rect' || o.type === 'ellipse';
  const fontPx = defaultFontSize(o) * s;
  const isText = o.type === 'text';
  const pad = isText ? 0 : PADDING;
  const boxH = o.h * s;
  const lines = Math.max(1, (ref.current?.value ?? o.text).split('\n').length);
  const centreTop = Math.max(pad * s, (boxH - lines * fontPx * LINE_HEIGHT) / 2);

  return (
    <textarea
      ref={ref}
      data-testid="text-editor"
      aria-label={EDITOR_LABEL[o.type] ?? 'Object text'}
      spellCheck={false}
      onChange={(e) => setObjectText(doc, id, e.target.value, originFor())}
      onBlur={() => stop()}
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.preventDefault();
          stop();
        }
        e.stopPropagation();
      }}
      onMouseDown={(e) => e.stopPropagation()}
      className="absolute z-20 resize-none overflow-hidden border-0 bg-transparent outline-2 outline-offset-2 outline-indigo-600"
      style={{
        left: viewport.x + o.x * s,
        top: viewport.y + o.y * s,
        width: o.w * s,
        height: boxH,
        paddingLeft: pad * s,
        paddingRight: pad * s,
        paddingTop: isRect ? centreTop : pad * s,
        paddingBottom: pad * s,
        fontFamily: FONT,
        fontSize: fontPx,
        lineHeight: LINE_HEIGHT,
        textAlign: o.align ?? (isRect ? 'center' : 'left'),
        color: o.color ?? '#1e293b',
        borderRadius: 6 * s,
      }}
    />
  );
}
