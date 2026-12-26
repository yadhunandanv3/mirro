import { AlignCenter, AlignLeft, AlignRight, ArrowDown, ArrowUp, ChevronsDown, ChevronsUp, Copy, Layers, Trash2 } from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { duplicateObjects } from '../../canvas/clipboard.js';
import { useCanvasStore } from '../../canvas/canvasStore.js';
import { normBox, unionBox } from '../../canvas/geometry.js';
import { arrange, removeObjects, setStyle } from '../../canvas/operations.js';
import { worldToScreen } from '../../canvas/viewport.js';

export const PASTELS = [
  ['Yellow', '#FEF08A'],
  ['Green', '#BBF7D0'],
  ['Blue', '#BFDBFE'],
  ['Purple', '#DDD6FE'],
  ['Pink', '#FBCFE8'],
  ['Orange', '#FED7AA'],
  ['White', '#FFFFFF'],
];
const STROKES = [
  ['Indigo', '#6366F1'],
  ['Slate', '#475569'],
  ['Black', '#0F172A'],
  ['Rose', '#E11D48'],
  ['Emerald', '#059669'],
  ['Amber', '#D97706'],
];
const TEXT_COLORS = [
  ['Ink', '#1E293B'],
  ['Slate', '#64748B'],
  ['Indigo', '#4F46E5'],
  ['Rose', '#E11D48'],
  ['Emerald', '#059669'],
  ['Amber', '#D97706'],
];
const WIDTHS = [1, 2, 4];
const SIZES = [12, 14, 16, 20, 24, 28, 36];
const ARRANGE = [
  ['front', 'Bring to front', ChevronsUp],
  ['forward', 'Bring forward', ArrowUp],
  ['backward', 'Send backward', ArrowDown],
  ['back', 'Send to back', ChevronsDown],
];

const hex = (c) => c.replace('#', '').toUpperCase();
const btn = 'flex h-8 min-w-8 items-center justify-center rounded-lg px-1.5 text-slate-600 hover:bg-slate-100 focus-visible:outline-2 focus-visible:outline-indigo-600';

function Swatches({ items, value, onPick, prefix, transparent = false }) {
  return (
    <div className="flex flex-wrap items-center gap-1.5 p-1.5">
      {items.map(([name, color]) => (
        <button key={color} type="button" title={name} aria-label={name} data-testid={`${prefix}-${hex(color)}`} aria-pressed={value?.toUpperCase() === color} onClick={() => onPick(color)} className={`h-6 w-6 rounded-full ring-1 ring-slate-300 ${value?.toUpperCase() === color ? 'outline-2 outline-offset-2 outline-indigo-600' : ''}`} style={{ backgroundColor: color }} />
      ))}
      {transparent && (
        <button type="button" title="Transparent" aria-label="Transparent" data-testid={`${prefix}-transparent`} aria-pressed={value === 'transparent'} onClick={() => onPick('transparent')} className="h-6 w-6 rounded-full bg-[linear-gradient(135deg,#fff_45%,#E11D48_45%,#E11D48_55%,#fff_55%)] ring-1 ring-slate-300" />
      )}
    </div>
  );
}

/**
 * The compact toolbar that floats next to the selection. It only offers what applies to the selected types, never appears for
 * read-only roles (it is not rendered for them), and every change goes through the shared CRDT operations as one undo step.
 */
export default function ContextToolbar({ view, doc }) {
  const selectedIds = useCanvasStore((s) => s.selectedIds);
  const viewport = useCanvasStore((s) => s.viewport);
  const size = useCanvasStore((s) => s.size);
  const busy = useCanvasStore((s) => s.busy);
  const editing = useCanvasStore((s) => s.editingId);
  const tool = useCanvasStore((s) => s.tool);
  useSyncExternalStore(view.subscribeAny, view.getVersion);
  const [open, setOpen] = useState(null);
  const ref = useRef(null);
  const popRef = useRef(null);
  const anchor = useRef(0); // x of the button that opened the popover, relative to the toolbar
  const [popSize, setPopSize] = useState({ w: 0, h: 0 });
  const selectedKey = selectedIds.join(',');

  // A popover belongs to ONE selection and one moment: it closes when the selection, tool or editing state changes, on Escape, and when the
  // pointer is pressed anywhere outside the toolbar. The outside press must not be swallowed: the same press (or the second click of a
  // double-click) still reaches the canvas, so selecting, dragging and double-click-to-edit keep working while a menu is open.
  useEffect(() => setOpen(null), [selectedKey, editing, tool]);
  useEffect(() => {
    if (!open) return undefined;
    const away = (e) => {
      if (!ref.current?.contains(e.target)) setOpen(null);
    };
    const esc = (e) => e.key === 'Escape' && setOpen(null);
    document.addEventListener('pointerdown', away, true);
    document.addEventListener('keydown', esc);
    return () => {
      document.removeEventListener('pointerdown', away, true);
      document.removeEventListener('keydown', esc);
    };
  }, [open]);
  useLayoutEffect(() => {
    const el = popRef.current;
    if (el) setPopSize((p) => (p.w === el.offsetWidth && p.h === el.offsetHeight ? p : { w: el.offsetWidth, h: el.offsetHeight }));
  }, [open, selectedKey]);

  const items = selectedIds.map((id) => view.get(id)).filter(Boolean);
  if (!items.length || busy || editing || tool !== 'select') return null;

  const has = (...types) => items.some((o) => types.includes(o.type));
  const ids = (...types) => items.filter((o) => types.includes(o.type)).map((o) => o.id);
  const first = (...types) => items.find((o) => types.includes(o.type));
  const toggle = (name, e) => {
    if (e?.currentTarget) anchor.current = e.currentTarget.offsetLeft + e.currentTarget.offsetWidth / 2;
    setOpen((v) => (v === name ? null : name));
  };
  const apply = (types, fields, action) => {
    setStyle(doc, ids(...types), fields, action);
    setOpen(null); // a choice closes its popover
  };

  // placement: centred above the selection, kept inside the canvas
  const box = unionBox(items.map(normBox));
  const topLeft = worldToScreen(viewport, { x: box.x, y: box.y });
  const bottomRight = worldToScreen(viewport, { x: box.x + box.w, y: box.y + box.h });
  const width = ref.current?.offsetWidth ?? 320;
  const height = ref.current?.offsetHeight ?? 44;
  let left = (topLeft.x + bottomRight.x) / 2 - width / 2;
  let top = topLeft.y - height - 14;
  if (top < 8) top = bottomRight.y + 14;
  left = Math.max(76, Math.min(left, size.width - width - 8)); // 76: stay clear of the tool palette on the left
  top = Math.max(8, Math.min(top, size.height - height - 8));

  // Where the popover goes. It must not cover the selected object: the toolbar sits above the selection, so the popover opens ABOVE the
  // toolbar (or below the selection when there is no room above); when the toolbar was flipped below the selection, the other way round.
  // The last candidate (right under the toolbar, which may overlap the object) is only used when nothing else fits on screen.
  const selTop = Math.min(topLeft.y, bottomRight.y);
  const selBottom = Math.max(topLeft.y, bottomRight.y);
  const popW = popSize.w || 220;
  const popH = popSize.h || 48;
  const toolbarAbove = top + height <= selTop + 1;
  const fits = (y) => y >= 8 && y + popH <= size.height - 8;
  const candidates = toolbarAbove ? [top - popH - 6, selBottom + 8, top + height + 6] : [top + height + 6, selTop - popH - 8, top - popH - 6];
  const popTopAbs = Math.max(8, Math.min(candidates.find(fits) ?? candidates[candidates.length - 1], size.height - popH - 8));
  const popLeftAbs = Math.max(8, Math.min(left + (anchor.current || width / 2) - popW / 2, size.width - popW - 8));

  const sticky = first('sticky');
  const shape = first('rect', 'ellipse', 'frame');
  const text = first('text');
  const connector = first('connector');
  const fontTarget = first('sticky', 'text');

  const Group = ({ children }) => <div className="flex items-center gap-0.5 border-r border-slate-200 pr-1 last:border-r-0 last:pr-0">{children}</div>;
  const Dot = ({ color, label, name, testid }) => (
    <button type="button" className={btn} title={label} aria-label={label} aria-expanded={open === name} data-testid={testid} onClick={(e) => toggle(name, e)}>
      <span className="h-4 w-4 rounded-full ring-1 ring-slate-400" style={{ backgroundColor: color === 'transparent' ? '#fff' : color, backgroundImage: color === 'transparent' ? 'linear-gradient(135deg,#fff 45%,#E11D48 45%,#E11D48 55%,#fff 55%)' : undefined }} />
    </button>
  );

  return (
    <div ref={ref} role="toolbar" aria-label="Object formatting" data-testid="ctx-toolbar" className="absolute z-20" style={{ left, top }} onMouseDown={(e) => e.stopPropagation()}>
      <div className="flex items-center gap-1 rounded-xl border border-slate-200 bg-white p-1 shadow-lg shadow-slate-900/10">
        {has('sticky') && (
          <Group>
            <Dot color={sticky.fill ?? '#FEF08A'} label="Note color" name="sticky-fill" testid="ctx-fill" />
          </Group>
        )}
        {has('rect', 'ellipse', 'frame') && (
          <Group>
            <Dot color={shape.fill ?? (shape.type === 'frame' ? '#EEF0FE' : '#FFFFFF')} label="Fill color" name="shape-fill" testid="ctx-fill" />
            <Dot color={shape.stroke ?? '#6366F1'} label="Stroke color" name="shape-stroke" testid="ctx-stroke" />
            <button type="button" className={btn} title="Stroke width" aria-label="Stroke width" aria-expanded={open === 'width'} data-testid="ctx-width" onClick={(e) => toggle('width', e)}>
              <span className="w-4 rounded bg-slate-600" style={{ height: Math.min(shape.strokeWidth ?? 2, 4) }} />
            </button>
          </Group>
        )}
        {has('connector') && (
          <Group>
            <Dot color={connector.stroke ?? '#475569'} label="Line color" name="line-stroke" testid="ctx-stroke" />
            <button type="button" className={btn} title="Line width" aria-label="Line width" aria-expanded={open === 'width'} data-testid="ctx-width" onClick={(e) => toggle('width', e)}>
              <span className="w-4 rounded bg-slate-600" style={{ height: Math.min(connector.strokeWidth ?? 2, 4) }} />
            </button>
          </Group>
        )}
        {has('sticky', 'text') && (
          <Group>
            <select aria-label="Text size" data-testid="ctx-font-size" value={fontTarget.fontSize ?? (fontTarget.type === 'text' ? 20 : 16)} onChange={(e) => apply(['sticky', 'text'], { fontSize: Number(e.target.value) }, 'font-size')} className="h-8 rounded-lg border-0 bg-transparent px-1 text-sm text-slate-700 hover:bg-slate-100">
              {SIZES.map((s) => (
                <option key={s} value={s}>
                  {s}
                </option>
              ))}
            </select>
          </Group>
        )}
        {has('text') && (
          <Group>
            <Dot color={text.color ?? '#1E293B'} label="Text color" name="text-color" testid="ctx-text-color" />
            {[
              ['left', AlignLeft],
              ['center', AlignCenter],
              ['right', AlignRight],
            ].map(([a, Icon]) => (
              <button key={a} type="button" className={`${btn} ${(text.align ?? 'left') === a ? 'bg-indigo-50 text-indigo-700' : ''}`} title={`Align ${a}`} aria-label={`Align ${a}`} aria-pressed={(text.align ?? 'left') === a} data-testid={`ctx-align-${a}`} onClick={() => apply(['text'], { align: a }, 'align')}>
                <Icon size={16} aria-hidden="true" />
              </button>
            ))}
          </Group>
        )}
        <Group>
          <button type="button" className={btn} title="Arrange" aria-label="Arrange" aria-expanded={open === 'arrange'} data-testid="ctx-arrange" onClick={(e) => toggle('arrange', e)}>
            <Layers size={16} aria-hidden="true" />
          </button>
          <button type="button" className={btn} title="Duplicate (Ctrl+D)" aria-label="Duplicate" data-testid="ctx-duplicate" onClick={() => useCanvasStore.getState().select(duplicateObjects(doc, selectedIds))}>
            <Copy size={16} aria-hidden="true" />
          </button>
          <button
            type="button"
            className={`${btn} hover:bg-rose-50 hover:text-rose-600`}
            title="Delete (Delete)"
            aria-label="Delete"
            data-testid="ctx-delete"
            onClick={() => {
              removeObjects(doc, selectedIds);
              useCanvasStore.getState().select([]);
            }}
          >
            <Trash2 size={16} aria-hidden="true" />
          </button>
        </Group>
      </div>

      {open && (
        <div ref={popRef} className="absolute w-max max-w-xs rounded-xl border border-slate-200 bg-white shadow-lg shadow-slate-900/10" style={{ left: popLeftAbs - left, top: popTopAbs - top }} data-testid="ctx-popover">
          {open === 'sticky-fill' && <Swatches items={PASTELS} value={sticky?.fill ?? '#FEF08A'} prefix="fill" onPick={(c) => apply(['sticky'], { fill: c }, 'sticky-color')} />}
          {open === 'shape-fill' && <Swatches items={PASTELS} value={shape?.fill ?? '#FFFFFF'} prefix="fill" transparent onPick={(c) => apply(['rect', 'ellipse', 'frame'], { fill: c }, 'fill')} />}
          {open === 'shape-stroke' && <Swatches items={STROKES} value={shape?.stroke ?? '#6366F1'} prefix="stroke" onPick={(c) => apply(['rect', 'ellipse', 'frame'], { stroke: c }, 'stroke')} />}
          {open === 'line-stroke' && <Swatches items={STROKES} value={connector?.stroke ?? '#475569'} prefix="stroke" onPick={(c) => apply(['connector'], { stroke: c }, 'stroke')} />}
          {open === 'text-color' && <Swatches items={TEXT_COLORS} value={text?.color ?? '#1E293B'} prefix="color" onPick={(c) => apply(['text'], { color: c }, 'text-color')} />}
          {open === 'width' && (
            <div className="flex items-center gap-1 p-1.5">
              {WIDTHS.map((w) => (
                <button key={w} type="button" className={`${btn} w-10 ${(shape ?? connector)?.strokeWidth === w || (!(shape ?? connector)?.strokeWidth && w === 2) ? 'bg-indigo-50' : ''}`} aria-label={`Width ${w}`} data-testid={`width-${w}`} onClick={() => apply(['rect', 'ellipse', 'frame', 'connector'], { strokeWidth: w }, 'stroke-width')}>
                  <span className="w-6 rounded bg-slate-700" style={{ height: w }} />
                </button>
              ))}
            </div>
          )}
          {open === 'arrange' && (
            <ul className="p-1" role="menu">
              {ARRANGE.map(([mode, label, Icon]) => (
                <li key={mode} role="none">
                  <button type="button" role="menuitem" data-testid={`arrange-${mode}`} className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-sm text-slate-700 hover:bg-slate-100" onClick={() => arrange(doc, selectedIds, mode)}>
                    <Icon size={15} aria-hidden="true" /> {label}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
