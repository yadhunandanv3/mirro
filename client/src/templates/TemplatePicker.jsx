import { LayoutTemplate } from 'lucide-react';
import { useMemo, useRef } from 'react';
import { fitToBounds } from '../canvas/viewport.js';
import { useCanvasStore } from '../canvas/canvasStore.js';
import Button from '../components/ui/Button.jsx';
import Modal from '../components/ui/Modal.jsx';
import { toast } from '../stores/toastStore.js';
import { buildSvg } from '../export/svgBuilder.js';
import { insertTemplate } from './insertTemplate.js';
import { TEMPLATES } from './templates.js';

/** A small picture of the template: the export module's own SVG, drawn from the template data, shown as an image (no script can run inside an image). */
function Preview({ items, label }) {
  const src = useMemo(() => {
    const { svg } = buildSvg(items.map((o, i) => ({ ...o, id: o.key ?? i })).map((o) => (o.type === 'connector' ? { ...o, ...connectorBox(items, o) } : o)), { padding: 24, scale: 0.3 });
    return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
  }, [items]);
  return <img src={src} alt={label} className="h-44 w-full rounded-lg border border-slate-200 bg-white object-contain" draggable={false} />;
}
function connectorBox(items, c) {
  const a = items.find((i) => i.key === c.from); const b = items.find((i) => i.key === c.to);
  if (!a || !b) return {};
  const sx = a.x + a.w; const sy = a.y + a.h / 2; const ex = b.x; const ey = b.y + b.h / 2;
  return { x: sx, y: sy, w: ex - sx, h: ey - sy };
}

/**
 * Template gallery (Phase 11B). "Use template" inserts the template's native objects in free space, as one undoable step, and fits THIS browser's view
 * to it (other participants' views are not touched). Only editors and owners get here (the caller checks the role).
 */
export default function TemplatePicker({ doc, view, userId, onClose }) {
  const busy = useRef(false);
  const cards = useMemo(() => TEMPLATES.map((t) => ({ t, items: t.build() })), []);
  const use = (template, items) => {
    if (busy.current) return; // a double click inserts once
    busy.current = true;
    try {
      const st = useCanvasStore.getState();
      const { ids, bounds } = insertTemplate(doc, view, template, { viewport: st.viewport, canvasSize: st.size, userId, items });
      st.select([]);
      st.setViewport(fitToBounds(bounds, st.size, 60));
      toast.success(`Inserted the ${template.name} template (${ids.length} objects). Press Ctrl+Z to undo.`);
      onClose();
    } catch {
      busy.current = false;
      toast.error?.('The template could not be inserted.');
    }
  };
  return (
    <Modal title="Templates" description="Start from a ready-made layout. Everything is made of normal notes, frames and shapes that you can edit, move and delete." onClose={onClose} size="lg">
      <div data-testid="template-picker" className="grid gap-4 sm:grid-cols-2">
        {cards.map(({ t, items }) => (
          <section key={t.id} data-testid={`template-card-${t.id}`} className="flex flex-col gap-2 rounded-xl border border-slate-200 p-3">
            <Preview items={items} label={`Preview of the ${t.name} template`} />
            <h3 className="flex items-center gap-1.5 text-sm font-semibold text-slate-900"><LayoutTemplate size={15} aria-hidden="true" /> {t.name}</h3>
            <p className="flex-1 text-xs text-slate-600">{t.description}</p>
            <p className="text-[11px] text-slate-500">{items.length} editable objects</p>
            <Button size="sm" data-testid={`template-use-${t.id}`} onClick={() => use(t, items)}>Use template</Button>
          </section>
        ))}
      </div>
      <div className="mt-4 flex justify-end"><Button variant="secondary" data-testid="template-cancel" onClick={onClose}>Cancel</Button></div>
    </Modal>
  );
}
