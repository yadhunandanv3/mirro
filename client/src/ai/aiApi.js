import { api } from '../lib/api.js';

/** Thin wrappers around the AI endpoints (docs/API.md section "AI facilitator"). Every call is authenticated by lib/api.js. */
const board = (id) => `/api/boards/${encodeURIComponent(id)}/ai`;
const job = (id) => `/api/ai/jobs/${encodeURIComponent(id)}`;

export const listAiJobs = (boardId, signal) => api(`${board(boardId)}/jobs`, { signal });
export const startCluster = (boardId, selectedIds) => api(`${board(boardId)}/cluster`, { method: 'POST', body: { selectedIds } });
export const startDiagram = (boardId, prompt, viewport) => api(`${board(boardId)}/diagram`, { method: 'POST', body: { prompt, ...(viewport ? { viewport } : {}) } });
export const startSummary = (boardId) => api(`${board(boardId)}/summary`, { method: 'POST', body: {} });
export const cancelAiJob = (id) => api(`${job(id)}/cancel`, { method: 'POST' });
export const undoAiJob = (id) => api(`${job(id)}/undo`, { method: 'POST' });
export const redoAiJob = (id) => api(`${job(id)}/redo`, { method: 'POST' });

/** A short, honest sentence for an API error (never the raw server text for unexpected cases). */
export function aiErrorMessage(err) {
  const known = {
    ai_busy: 'Mirro AI is already working on this board. Wait for it to finish or cancel it.',
    ai_unavailable: 'AI is not set up on this server yet.',
    not_enough_notes: err?.message,
    validation_failed: err?.message,
    rate_limited: 'Too many requests. Please wait a moment.',
    forbidden: 'Only editors can use Mirro AI.',
    not_applied: err?.message,
  };
  return known[err?.code] ?? (err?.message || 'Something went wrong. Please try again.');
}
