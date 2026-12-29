/** How a conflict copy's title ends: the losing side of two edits, kept as an entry of its own (every app writes it so). */
export const CONFLICT_COPY_SUFFIX = ' (conflict copy)';

/** Whether an entry is a conflict copy. It's kept for the person to look at, so it's never sent on as something new. */
export const isConflictCopy = (card: { title?: unknown }): boolean =>
  typeof card.title === 'string' && card.title.endsWith(CONFLICT_COPY_SUFFIX);

/**
 * Whether two stored values say the same thing. The order of an object's fields doesn't count: each app writes them in
 * its own, so the same message brought in on two devices would otherwise look like two edits.
 */
export function sameJson(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, i) => sameJson(x, b[i]));
  }
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  // A field left undefined isn't stored, so it's the same as one that isn't there.
  const stored = (o: object) => Object.entries(o).filter(([, v]) => v !== undefined);
  const mine = stored(a);
  return mine.length === stored(b).length && mine.every(([k, v]) => Object.hasOwn(b, k) && sameJson(v, (b as Record<string, unknown>)[k]));
}
