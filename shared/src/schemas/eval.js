import { z } from 'zod';
import { MAX_TEXT_LENGTH, OBJECT_TYPES } from '../constants.js';

/**
 * Evaluation API contract (company assignment, "Test hooks").
 *   POST  /api/eval/session                    -> evalSessionResponseSchema
 *   GET   /api/boards/{board_id}/objects       -> objectsListResponseSchema
 *   POST  /api/boards/{board_id}/objects       -> body createObjectBodySchema, response createObjectResponseSchema
 *   PATCH /api/boards/{board_id}/objects/{id}  -> body patchObjectBodySchema, response evalObjectSchema (assumption A2)
 *
 * Requests are parsed liberally: unknown fields are stripped and numeric strings are coerced.
 */

export const objectTypeSchema = z.enum(OBJECT_TYPES);

// A number, or a numeric string. null, '', booleans and arrays are rejected instead of silently becoming 0 or 1.
const finiteNumber = z
  .union([z.number(), z.string().trim().min(1)])
  .pipe(z.coerce.number())
  .refine(Number.isFinite, 'must be a finite number');
const textSchema = z.string().max(MAX_TEXT_LENGTH);
const colorSchema = z.string().max(40);
const alignSchema = z.enum(['left', 'center', 'right']);
/** A connector end: attached to an object ({id}) or a free point ({x, y}). */
const connectorEndSchema = z.union([z.object({ id: z.string().min(1).max(64) }), z.object({ x: finiteNumber, y: finiteNumber })]);

export const evalSessionResponseSchema = z.object({
  board_id: z.string().min(1),
  owner_token: z.string().min(1),
  editor_token: z.string().min(1),
  commenter_token: z.string().min(1),
  viewer_token: z.string().min(1),
});

/** Fields a client may set when creating an object. */
export const createObjectBodySchema = z.object({
  type: objectTypeSchema,
  x: finiteNumber.default(0),
  y: finiteNumber.default(0),
  w: finiteNumber.optional(),
  h: finiteNumber.optional(),
  text: textSchema.default(''),
  fill: colorSchema.optional(),
  stroke: colorSchema.optional(),
  fontSize: finiteNumber.optional(),
  rotation: finiteNumber.optional(),
  z: finiteNumber.optional(),
  parentId: z.string().max(64).nullable().optional(),
  color: colorSchema.optional(),
  align: alignSchema.optional(),
  from: connectorEndSchema.optional(),
  to: connectorEndSchema.optional(),
});

/** Fields a client may change with PATCH. `id` and `type` are immutable and are stripped. */
export const patchObjectBodySchema = z.object({
  x: finiteNumber.optional(),
  y: finiteNumber.optional(),
  w: finiteNumber.optional(),
  h: finiteNumber.optional(),
  text: textSchema.optional(),
  fill: colorSchema.optional(),
  stroke: colorSchema.optional(),
  fontSize: finiteNumber.optional(),
  rotation: finiteNumber.optional(),
  z: finiteNumber.optional(),
  parentId: z.string().max(64).nullable().optional(),
  color: colorSchema.optional(),
  align: alignSchema.optional(),
  from: connectorEndSchema.optional(),
  to: connectorEndSchema.optional(),
});

export const createObjectResponseSchema = z.object({ id: z.string().min(1) });

/** One object as returned by GET and PATCH. Extra fields (fill, z, from, to, ...) are allowed. */
export const evalObjectSchema = z
  .object({
    id: z.string().min(1),
    type: objectTypeSchema,
    x: z.number(),
    y: z.number(),
    w: z.number(),
    h: z.number(),
    text: z.string(),
  })
  .passthrough();

export const objectsListResponseSchema = z.object({ objects: z.array(evalObjectSchema) });

export const errorBodySchema = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    details: z.unknown().optional(),
  }),
});
