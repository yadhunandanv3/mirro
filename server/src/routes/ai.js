import { Router } from 'express';
import { clusterRequestSchema, diagramRequestSchema, summaryRequestSchema } from '@mirro/shared/ai';
import { parse, uuidParam } from '../lib/http.js';

/**
 * AI facilitator endpoints (Phase 6). Job creation is asynchronous: the request is validated, a job row is queued and HTTP 202
 * is returned at once; the worker does the rest. Permissions: editors and owners generate, read progress and undo or redo;
 * viewers and commenters are refused (403) before anything is read or queued.
 *
 *   POST /api/boards/:id/ai/cluster   { selectedIds }
 *   POST /api/boards/:id/ai/diagram   { prompt, viewport? }
 *   POST /api/boards/:id/ai/summary   {}
 *   GET  /api/boards/:id/ai/jobs
 *   GET  /api/ai/jobs/:id
 *   POST /api/ai/jobs/:id/cancel | undo | redo
 */
export function createAiRouters({ aiService, requireAuth, requireBoard, limiters }) {
  const board = Router({ mergeParams: true });
  board.use(limiters.api, requireAuth);

  const create = (type, prepare) => async (req, res) => {
    const params = await prepare(req);
    const { job, duplicate } = await aiService.create({ board: req.board, user: req.user, type, params });
    res.status(202).json({ job, duplicate });
  };
  board.post('/cluster', limiters.aiCreate, requireBoard('ai.run'), create('cluster', async (req) => {
    const { selectedIds } = parse(clusterRequestSchema, req.body);
    return aiService.prepareCluster({ boardId: req.board.id, userId: req.user.id, selectedIds: [...new Set(selectedIds)] });
  }));
  board.post('/diagram', limiters.aiCreate, requireBoard('ai.run'), create('diagram', async (req) => {
    const { prompt, viewport } = parse(diagramRequestSchema, req.body);
    return { prompt, ...(viewport ? { viewport: { x: Math.round(viewport.x), y: Math.round(viewport.y) } } : {}) };
  }));
  board.post('/summary', limiters.aiCreate, requireBoard('ai.run'), create('summary', async (req) => {
    parse(summaryRequestSchema, req.body);
    return {};
  }));
  board.get('/jobs', requireBoard('ai.run'), async (req, res) => {
    const [jobs, quota] = await Promise.all([aiService.list(req.board.id, req.query.limit), aiService.quota()]);
    res.json({ jobs, quota, ai: { available: aiService.available } });
  });

  const jobs = Router();
  jobs.use(limiters.api, requireAuth);
  jobs.get('/:jobId', async (req, res) => {
    const row = await aiService.getForUser(uuidParam(req, 'jobId'), req.user.id);
    res.json({ job: aiService.describe(row) });
  });
  jobs.post('/:jobId/cancel', async (req, res) => {
    const row = await aiService.getForUser(uuidParam(req, 'jobId'), req.user.id);
    res.json({ job: await aiService.cancel(row) });
  });
  jobs.post('/:jobId/undo', async (req, res) => {
    const row = await aiService.getForUser(uuidParam(req, 'jobId'), req.user.id, 'ai.undo');
    res.json({ result: await aiService.undo(row, req.user.id) });
  });
  jobs.post('/:jobId/redo', async (req, res) => {
    const row = await aiService.getForUser(uuidParam(req, 'jobId'), req.user.id, 'ai.undo');
    res.json({ result: await aiService.redo(row, req.user.id) });
  });
  return { board, jobs };
}
