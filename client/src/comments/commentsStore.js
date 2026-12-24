import { create } from 'zustand';

/**
 * Interface state of comments (never saved, never shared): the thread being drafted, which thread to focus, and the text people
 * have typed but not yet sent. Drafts are kept here, in memory, so a failed or offline send never loses the text, and a retry
 * reuses the same `requestId` so the server can recognise the same submission twice.
 */
export const useCommentsStore = create((set, get) => ({
  draft: null, // { objectId } | { point:{x,y} } | null: a new thread is being started
  focus: null, // { threadId, nonce }: scroll the panel to this thread
  highlightId: null,
  texts: {}, // key -> { text, requestId }
  startDraft: (anchor) => set({ draft: { ...anchor, nonce: Date.now() } }),
  cancelDraft: () => set((s) => ({ draft: null, texts: Object.fromEntries(Object.entries(s.texts).filter(([k]) => k !== 'new')) })),
  focusThread: (threadId) => set({ focus: { threadId, nonce: Date.now() }, highlightId: threadId }),
  setHighlight: (id) => set({ highlightId: id }),
  getText: (key) => get().texts[key]?.text ?? '',
  /** The submission id of a draft: created on first use and kept until the draft is sent. */
  requestIdFor: (key) => {
    const entry = get().texts[key];
    if (entry?.requestId) return entry.requestId;
    const requestId = crypto.randomUUID();
    set((s) => ({ texts: { ...s.texts, [key]: { text: s.texts[key]?.text ?? '', requestId } } }));
    return requestId;
  },
  setText: (key, text) => set((s) => ({ texts: { ...s.texts, [key]: { text, requestId: s.texts[key]?.requestId ?? null } } })),
  clearText: (key) => set((s) => ({ texts: Object.fromEntries(Object.entries(s.texts).filter(([k]) => k !== key)) })),
  reset: () => set({ draft: null, focus: null, highlightId: null, texts: {} }),
}));
