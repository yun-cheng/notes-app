import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import type { Card } from '../domain/types';
import { heldAsTooMany, heldForAge, whyNotSent } from './sendRule';

interface Vectors {
  me: string;
  since: number;
  now: number;
  cases: { name: string; card: Partial<Card>; deleted?: true; autoDelete?: true; expected: string | null }[];
  waiting: { name: string; groups: { count: number; createdAt: number; batch?: string }[]; held: number }[];
}
const v = JSON.parse(readFileSync(new URL('../../spec/vectors/telegram-send.json', import.meta.url), 'utf8')) as Vectors;

it.each(v.cases)('sends or keeps back: $name', ({ card, deleted, autoDelete, expected }) => {
  const entry = { id: 'c', vaultId: 'v', updatedAt: v.now, deleted: !!deleted, tags: [], ...card } as unknown as Card;
  expect(whyNotSent(entry, { me: v.me, since: v.since, now: v.now, autoDelete: !!autoDelete })).toBe(expected);
});

it.each(v.waiting)('holds back too many at once: $name', ({ groups, held }) => {
  const waiting = groups.flatMap((g, i) => Array.from({ length: g.count }, (_, n) => ({ id: `${i}-${n}`, createdAt: g.createdAt, batch: g.batch })));
  expect(heldAsTooMany(waiting, v.now)).toHaveLength(held);
});

it('says how many were kept back', () => {
  expect(heldForAge(1)).toBe('An entry written over a day ago wasn’t sent to Telegram.');
  expect(heldForAge(3)).toBe('3 entries written over a day ago weren’t sent to Telegram.');
});
