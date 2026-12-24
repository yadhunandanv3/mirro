import { describe, expect, it } from 'vitest';
import { COMMENT_BODY_MAX, MAX_MENTIONS, bodyParts, findMentions, mentionedIds, plainBody, rewriteMentions } from '@mirro/shared/comments';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';

describe('mention tokens', () => {
  it('finds well formed tokens with their id and name', () => {
    const found = findMentions(`hi @[Ada Lovelace](user:${A}) and @[Bob](user:${B})`);
    expect(found.map((m) => [m.userId, m.name])).toEqual([[A, 'Ada Lovelace'], [B, 'Bob']]);
  });
  it('ignores malformed tokens', () => {
    for (const bad of ['@[x](user:not-a-uuid)', `@[](user:${A})`, `@[x]user:${A}`, `[x](user:${A})`, `@[x](user:${A.slice(1)})`, `@[x](team:${A})`, '@plain'])
      expect(findMentions(bad), bad).toEqual([]);
  });
  it('lists each person once, in order, and caps the count', () => {
    expect(mentionedIds(`@[A](user:${A}) @[A again](user:${A}) @[B](user:${B})`)).toEqual([A, B]);
    const many = Array.from({ length: MAX_MENTIONS + 5 }, (_, i) => `@[P${i}](user:${(`00000000-0000-4000-8000-${String(i).padStart(12, '0')}`)})`).join(' ');
    expect(mentionedIds(many).length).toBeLessThanOrEqual(MAX_MENTIONS);
  });
  it('rewrites tokens of people that are not allowed into plain text and renames the others from trusted data', () => {
    const out = rewriteMentions(`x @[Fake](user:${A}) y @[Whatever](user:${B})`, (id) => (id === B ? 'Real Bob' : null));
    expect(out).toBe(`x @Fake y @[Real Bob](user:${B})`);
  });
  it('splits a body into text and mention parts and never produces markup', () => {
    const parts = bodyParts(`<b>hi</b> @[Ada](user:${A})!`);
    expect(parts).toEqual([{ text: '<b>hi</b> ' }, { mention: { userId: A, name: 'Ada' } }, { text: '!' }]);
  });
  it('makes a short plain excerpt for notifications', () => {
    expect(plainBody(`hello @[Ada](user:${A}) there`)).toBe('hello @Ada there');
    expect(plainBody('a'.repeat(500), 20).length).toBeLessThanOrEqual(21);
    expect(COMMENT_BODY_MAX).toBe(2000);
  });
});
