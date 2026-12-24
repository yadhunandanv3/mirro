import { describe, expect, it } from 'vitest';
import {
  OBJECT_TYPES,
  createObjectBodySchema,
  createObjectResponseSchema,
  errorBodySchema,
  evalObjectSchema,
  evalSessionResponseSchema,
  objectsListResponseSchema,
  patchObjectBodySchema,
  toErrorBody,
} from '@mirro/shared';

describe('evaluation contract schemas', () => {
  it('lists exactly the six object types from the assignment', () => {
    expect([...OBJECT_TYPES]).toEqual(['sticky', 'rect', 'ellipse', 'text', 'connector', 'frame']);
  });

  it('accepts the session response with exactly the five required keys', () => {
    const ok = {
      board_id: 'b',
      owner_token: 'o',
      editor_token: 'e',
      commenter_token: 'c',
      viewer_token: 'v',
    };
    expect(evalSessionResponseSchema.safeParse(ok).success).toBe(true);
    expect(evalSessionResponseSchema.safeParse({ ...ok, viewer_token: undefined }).success).toBe(false);
  });

  it('parses a create body from the assignment', () => {
    const parsed = createObjectBodySchema.parse({ type: 'sticky', x: 10, y: 20, w: 180, h: 180, text: 'hello' });
    expect(parsed).toMatchObject({ type: 'sticky', x: 10, y: 20, w: 180, h: 180, text: 'hello' });
  });

  it('is liberal: defaults missing fields, coerces numeric strings and strips unknown fields', () => {
    const parsed = createObjectBodySchema.parse({ type: 'rect', x: '12.5', y: '3', bogus: 1 });
    expect(parsed.x).toBe(12.5);
    expect(parsed.y).toBe(3);
    expect(parsed.text).toBe('');
    expect(parsed).not.toHaveProperty('bogus');
  });

  it('rejects an unknown object type and non-numeric coordinates', () => {
    expect(createObjectBodySchema.safeParse({ type: 'circle', x: 1, y: 1 }).success).toBe(false);
    expect(createObjectBodySchema.safeParse({ type: 'sticky', x: 'abc', y: 1 }).success).toBe(false);
  });

  it('allows partial PATCH bodies and strips immutable id/type', () => {
    const parsed = patchObjectBodySchema.parse({ id: 'nope', type: 'frame', x: 5, text: 'moved' });
    expect(parsed).toEqual({ x: 5, text: 'moved' });
    expect(patchObjectBodySchema.parse({})).toEqual({});
  });

  it('validates the create response and the objects list', () => {
    expect(createObjectResponseSchema.safeParse({ id: 'abc' }).success).toBe(true);
    const object = { id: '1', type: 'sticky', x: 0, y: 0, w: 1, h: 1, text: '', fill: '#fff' };
    expect(evalObjectSchema.safeParse(object).success).toBe(true);
    const list = objectsListResponseSchema.parse({ objects: [object] });
    expect(list.objects[0].fill).toBe('#fff');
    expect(objectsListResponseSchema.safeParse({ objects: [{ ...object, text: null }] }).success).toBe(false);
  });

  it('uses one error envelope', () => {
    const body = toErrorBody('forbidden', 'nope');
    expect(body).toEqual({ error: { code: 'forbidden', message: 'nope' } });
    expect(errorBodySchema.safeParse(body).success).toBe(true);
  });
});
