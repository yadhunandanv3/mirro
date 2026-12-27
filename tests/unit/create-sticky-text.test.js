import * as Y from 'yjs';
import { describe, expect, it } from 'vitest';
import { MAX_TEXT_LENGTH } from '@mirro/shared';
import { getObjects as objects, validateObjectFields } from '@mirro/shared/doc';
import { createSticky } from '../../client/src/canvas/operations.js';
import { localOrigin } from '../../client/src/realtime/origins.js';

describe('createSticky (used by the Sticky tool and by voice notes)', () => {
  it('without text it still makes an empty note (existing callers)', () => {
    const doc = new Y.Doc();
    const id = createSticky(doc, { x: 500, y: 400 }, { userId: 'u1', origin: localOrigin('t') });
    const o = objects(doc).get(id);
    expect(o.get('type')).toBe('sticky'); expect(o.get('text').toString()).toBe('');
    expect(o.get('x') + o.get('w') / 2).toBe(500);
  });
  it('with text the note and its text are ONE transaction (one undo step)', () => {
    const doc = new Y.Doc(); let transactions = 0; doc.on('afterTransaction', () => { transactions++; });
    const id = createSticky(doc, { x: 0, y: 0 }, { userId: 'u1', origin: localOrigin('voice'), text: 'Call the supplier' });
    expect(transactions).toBe(1);
    expect(objects(doc).get(id).get('text').toString()).toBe('Call the supplier');
  });
  it('the existing content limit is the shared one: the same validation the server applies accepts the limit and refuses one more character', () => {
    const base = { type: 'sticky', x: 0, y: 0, w: 180, h: 150 };
    expect(validateObjectFields({ ...base, text: 'x'.repeat(MAX_TEXT_LENGTH) }).ok).toBe(true);
    expect(validateObjectFields({ ...base, text: 'x'.repeat(MAX_TEXT_LENGTH + 1) }).ok).toBe(false);
  });
});
