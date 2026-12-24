import { useEffect, useState } from 'react';
import { Group, Layer, Rect, Text } from 'react-konva';
import { normBox } from '../canvas/geometry.js';
import { usePresenceSnapshot } from './usePresence.js';

/**
 * Outlines (in each person's colour) around the objects OTHER people have selected, with their name. A separate Konva layer
 * above the objects: it never listens to pointer events, so a remote selection can never lock or block an object, and it is
 * redrawn on its own without touching the object layer.
 */
export default function RemoteSelections({ store, view, scale }) {
  const { selections } = usePresenceSnapshot(store);
  const [, bump] = useState(0);
  // follow the selected objects when they move or are resized (batched to one redraw per frame)
  useEffect(() => {
    if (!selections.size) return undefined;
    let raf = 0;
    const off = view.subscribeAny(() => {
      if (!raf) raf = requestAnimationFrame(() => ((raf = 0), bump((n) => n + 1)));
    });
    return () => {
      off();
      cancelAnimationFrame(raf);
    };
  }, [selections, view]);

  const unit = 1 / scale;
  const items = [];
  for (const [id, people] of selections) {
    const o = view.get(id);
    if (!o) continue; // deleted: the stale outline is simply not drawn
    const b = normBox(o);
    people.forEach((p, i) => items.push({ key: `${id}:${p.userId}`, p, i, b }));
  }
  return (
    <Layer listening={false} name="remote-selections">
      {items.map(({ key, p, i, b }) => {
        const pad = (5 + i * 3) * unit;
        return (
          <Group key={key} listening={false}>
            <Rect x={b.x - pad} y={b.y - pad} width={b.w + pad * 2} height={b.h + pad * 2} stroke={p.color} strokeWidth={2 * unit} cornerRadius={8 * unit} dash={i ? [6 * unit, 4 * unit] : undefined} listening={false} />
            <Rect x={b.x - pad} y={b.y - pad - 17 * unit - i * 17 * unit} width={Math.min(140, 12 + p.name.length * 6.2) * unit} height={16 * unit} fill={p.color} cornerRadius={4 * unit} listening={false} />
            <Text x={b.x - pad + 5 * unit} y={b.y - pad - 14 * unit - i * 17 * unit} text={p.name} fontSize={10.5 * unit} fontStyle="bold" fill="#fff" listening={false} />
          </Group>
        );
      })}
    </Layer>
  );
}
