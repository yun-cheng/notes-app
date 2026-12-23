import { describe, expect, it } from 'vitest';
import { buildIndex } from '../../domain/cardIndex';
import { note } from '../../domain/testFixtures';
import { titleResolver } from './clipboardStyle';
import { linkOptions } from './Editor';

describe('card-link autocomplete and paste resolution privacy', () => {
  it('excludes view-once and expired cards from [[ linkOptions and pasted titleResolver', () => {
    const normal = note('n1', 'Project Secret');
    const viewOnce = note('v1', 'Bank PIN Secret', { viewOnce: true });
    const expired = note('e1', 'Expired Secret', { expiresAt: Date.now() - 60_000 });
    const idx = buildIndex([normal, viewOnce, expired]);

    const opts = linkOptions(idx, 'Secret');
    expect(opts.filter((o) => o.kind === 'card').map((o) => o.id)).toEqual(['n1']);

    const resolve = titleResolver(idx.live);
    expect(resolve('Project Secret')).toEqual({ id: 'n1', label: 'Project Secret' });
    expect(resolve('Bank PIN Secret')).toBeNull();
    expect(resolve('Expired Secret')).toBeNull();
  });
});
