import { z } from 'zod';

/**
 * Contracts of the AI facilitator (Phase 6), shared by the Express API, the worker, the realtime service and the browser.
 * Browser-safe: no Node imports.
 *
 * Three layers of data live here:
 *  1. the REQUESTS a user may make (what the API accepts),
 *  2. the MODEL OUTPUTS the worker accepts from the AI provider (always validated; the model is untrusted),
 *  3. the OPERATIONS the worker hands to the realtime service, which validates and applies them (the worker never writes
 *     the board itself).
 */

export const AI_JOB_TYPES = Object.freeze(['cluster', 'diagram', 'summary']);
export const AI_JOB_STATUSES = Object.freeze(['queued', 'running', 'applying', 'succeeded', 'failed', 'canceled']);
export const AI_ACTIVE_STATUSES = Object.freeze(['queued', 'running', 'applying']);

/** Real stages only. The browser shows exactly these; there are no invented percentages. */
export const AI_STAGES = Object.freeze({
  queued: 'Queued',
  reading: 'Reading board',
  waiting_quota: 'Waiting for the AI quota',
  generating: 'Generating with Gemini',
  validating: 'Validating response',
  applying: 'Applying to board',
  done: 'Completed',
  failed: 'Failed',
  canceled: 'Canceled',
});

/** Input and output bounds. Every one of them is enforced on the server. */
export const AI_LIMITS = Object.freeze({
  clusterMinNotes: 2,
  clusterMaxNotes: 40,
  clusterMaxThemes: 12,
  noteTextMax: 400, // characters of each note sent to the model
  labelMax: 60,
  diagramPromptMax: 500,
  diagramMaxNodes: 30,
  diagramMaxEdges: 60,
  summaryMaxObjects: 300,
  summaryObjectTextMax: 300,
  summaryInputMaxChars: 20000,
  summaryItemMax: 300,
  summaryMaxItems: 12,
  maxOps: 400,
});

const objectId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const coord = z.number().finite().min(-1e7).max(1e7);

// ---- 1. requests --------------------------------------------------------------------------------------------------------

export const clusterRequestSchema = z
  .object({ selectedIds: z.array(objectId).min(AI_LIMITS.clusterMinNotes).max(AI_LIMITS.clusterMaxNotes) })
  .strict();

export const diagramRequestSchema = z
  .object({
    prompt: z.string().trim().min(3, 'Describe the diagram in at least a few words').max(AI_LIMITS.diagramPromptMax),
    viewport: z.object({ x: coord, y: coord }).strict().optional(),
  })
  .strict();

export const summaryRequestSchema = z.object({}).strict();

// ---- 2. model outputs (validated again after the provider's own schema enforcement) ------------------------------------------

const label = z.string().trim().min(1).max(AI_LIMITS.labelMax);

export const clusterOutputSchema = z
  .object({
    clusters: z.array(z.object({ label, noteIds: z.array(z.string().min(1).max(64)).min(1) }).strict()).min(1).max(AI_LIMITS.clusterMaxThemes),
  })
  .strict();

export const DIAGRAM_NODE_TYPES = Object.freeze(['rect', 'ellipse']);

export const diagramOutputSchema = z
  .object({
    nodes: z
      .array(z.object({ key: z.string().trim().min(1).max(40), label, type: z.enum(DIAGRAM_NODE_TYPES) }).strict())
      .min(1)
      .max(AI_LIMITS.diagramMaxNodes),
    edges: z
      .array(z.object({ from: z.string().trim().min(1).max(40), to: z.string().trim().min(1).max(40), label: z.string().trim().max(AI_LIMITS.labelMax).optional() }).strict())
      .max(AI_LIMITS.diagramMaxEdges),
  })
  .strict();

const item = z.string().trim().min(1).max(AI_LIMITS.summaryItemMax);

export const summaryOutputSchema = z
  .object({
    summary: z.string().trim().min(1).max(1200),
    keyPoints: z.array(item).max(AI_LIMITS.summaryMaxItems),
    decisions: z.array(item).max(AI_LIMITS.summaryMaxItems),
    actionItems: z
      .array(z.object({ task: item, owner: z.string().trim().max(80).nullish().transform((v) => v ?? null), deadline: z.string().trim().max(80).nullish().transform((v) => v ?? null) }).strict())
      .max(AI_LIMITS.summaryMaxItems),
    openQuestions: z.array(item).max(AI_LIMITS.summaryMaxItems),
  })
  .strict();

// ---- 3. operations: worker -> realtime ---------------------------------------------------------------------------------------

const key = z.string().regex(/^[A-Za-z0-9_-]{1,40}$/);
const num = coord;
const size = z.number().finite().min(1).max(5000);

const createFrameOp = z
  .object({
    op: z.literal('createFrame'),
    key,
    title: z.string().max(AI_LIMITS.labelMax * 2),
    x: num,
    y: num,
    w: size,
    h: size,
    fill: z.string().max(40).optional(),
    stroke: z.string().max(40).optional(),
    // when present, the realtime service runs layoutFrameChildren on the frame after its children were assigned
    layout: z.object({ columns: z.number().int().min(1).max(12), gap: z.number().min(0).max(200), padding: z.number().min(0).max(200), titleSpace: z.number().min(0).max(200) }).strict().optional(),
  })
  .strict();

const createOp = z
  .object({
    op: z.literal('create'),
    key,
    type: z.enum(['sticky', 'rect', 'ellipse', 'text']),
    x: num,
    y: num,
    w: size,
    h: size,
    text: z.string().max(2000),
    fill: z.string().max(40).optional(),
    stroke: z.string().max(40).optional(),
    fontSize: z.number().min(8).max(96).optional(),
    color: z.string().max(40).optional(),
    align: z.enum(['left', 'center', 'right']).optional(),
    parentKey: key.optional(),
  })
  .strict();

const connectOp = z
  .object({ op: z.literal('connect'), key, fromKey: key, toKey: key, stroke: z.string().max(40).optional(), text: z.string().max(AI_LIMITS.labelMax).optional() })
  .strict();

/** An EXISTING note joins a frame the job created. `expected` is what the job read; if a person changed it meanwhile it is skipped. */
const adoptOp = z
  .object({
    op: z.literal('adopt'),
    id: objectId,
    frameKey: key,
    expected: z.object({ x: num, y: num, parentId: z.string().nullable() }).strict(),
  })
  .strict();

export const aiOpSchema = z.discriminatedUnion('op', [createFrameOp, createOp, connectOp, adoptOp]);
export const aiOpsSchema = z.array(aiOpSchema).min(1).max(AI_LIMITS.maxOps);

export const applyRequestSchema = z
  .object({
    jobId: z.string().uuid(),
    workerId: z.string().min(1).max(60),
    type: z.enum(AI_JOB_TYPES),
    ops: aiOpsSchema,
    bounds: z.object({ x: coord, y: coord, w: z.number().finite().min(0).max(1e7), h: z.number().finite().min(0).max(1e7) }).strict().optional(),
    meta: z.record(z.string(), z.unknown()).optional(),
    summary: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();

/** The JSON Schemas (Gemini response schema dialect) handed to the provider, one per task. Hand-written and small on purpose. */
export const AI_RESPONSE_SCHEMAS = Object.freeze({
  cluster: {
    type: 'OBJECT',
    properties: {
      clusters: {
        type: 'ARRAY',
        items: { type: 'OBJECT', properties: { label: { type: 'STRING' }, noteIds: { type: 'ARRAY', items: { type: 'STRING' } } }, required: ['label', 'noteIds'] },
      },
    },
    required: ['clusters'],
  },
  diagram: {
    type: 'OBJECT',
    properties: {
      nodes: {
        type: 'ARRAY',
        items: { type: 'OBJECT', properties: { key: { type: 'STRING' }, label: { type: 'STRING' }, type: { type: 'STRING', enum: [...DIAGRAM_NODE_TYPES] } }, required: ['key', 'label', 'type'] },
      },
      edges: {
        type: 'ARRAY',
        items: { type: 'OBJECT', properties: { from: { type: 'STRING' }, to: { type: 'STRING' }, label: { type: 'STRING' } }, required: ['from', 'to'] },
      },
    },
    required: ['nodes', 'edges'],
  },
  summary: {
    type: 'OBJECT',
    properties: {
      summary: { type: 'STRING' },
      keyPoints: { type: 'ARRAY', items: { type: 'STRING' } },
      decisions: { type: 'ARRAY', items: { type: 'STRING' } },
      actionItems: {
        type: 'ARRAY',
        items: {
          type: 'OBJECT',
          properties: { task: { type: 'STRING' }, owner: { type: 'STRING', nullable: true }, deadline: { type: 'STRING', nullable: true } },
          required: ['task'],
        },
      },
      openQuestions: { type: 'ARRAY', items: { type: 'STRING' } },
    },
    required: ['summary', 'keyPoints', 'decisions', 'actionItems', 'openQuestions'],
  },
});
