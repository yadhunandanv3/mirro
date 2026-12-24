import { assignParents, cloneObjects, expandWithChildren, readObject } from '@mirro/shared/doc';
import { localOrigin } from '../realtime/origins.js';

/**
 * The canvas clipboard: plain snapshots of the copied objects, kept in memory for this browser tab only (the system clipboard
 * is never touched, so normal copy and paste in text fields is unaffected). One paste or duplicate = one undo step.
 */
const STEP = 24;
let held = { boardId: null, objects: [], pastes: 0 };

export function copyObjects(doc, boardId, ids) {
  // a copied frame takes its contents with it
  const objects = expandWithChildren(doc, ids).map((id) => readObject(doc, id)).filter(Boolean);
  held = { boardId, objects, pastes: 0 };
  return objects.length;
}

export const hasClipboard = () => held.objects.length > 0;

/** Paste the clipboard (each repeated paste lands a little further away). Returns the new ids. */
export function pasteObjects(doc, { userId } = {}) {
  if (!held.objects.length) return [];
  held.pastes += 1;
  const d = STEP * held.pastes;
  return place(doc, held.objects, d, 'paste', userId);
}

/** Copy and paste in one step, without touching the clipboard. */
export function duplicateObjects(doc, ids, { userId } = {}) {
  const objects = expandWithChildren(doc, ids).map((id) => readObject(doc, id)).filter(Boolean);
  if (!objects.length) return [];
  return place(doc, objects, STEP, 'duplicate', userId);
}

/** Copy into the board in ONE transaction (one undo step); copies that land on a frame become its children. */
function place(doc, objects, offset, action, userId) {
  const origin = localOrigin(action);
  let map;
  doc.transact(() => {
    map = cloneObjects(doc, objects, { dx: offset, dy: offset, origin, userId });
    // Copies that kept their (copied) frame stay in it; only the others may be adopted by a frame they land on.
    // Re-running the rule for the first group would let an equal-sized original frame win the tie.
    const loose = [...map.values()].filter((id) => !doc.getMap('objects').get(id)?.get('parentId'));
    assignParents(doc, loose, { origin });
  }, origin);
  return [...map.values()];
}

export const clearClipboard = () => {
  held = { boardId: null, objects: [], pastes: 0 };
};
