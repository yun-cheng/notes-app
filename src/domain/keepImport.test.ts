import { describe, expect, it } from 'vitest';
import { isKeepNoteJson, keepCardId, mapKeepColor, parseKeepNote } from './keepImport';

describe('keepImport', () => {
  it('parses Google Keep Takeout JSON with checklists, labels, colors, pins, annotations, and attachments', async () => {
    const raw = {
      title: 'Weekend groceries',
      color: 'TEAL',
      isPinned: true,
      isArchived: false,
      isTrashed: false,
      createdTimestampUsec: 1700000000000000,
      userEditedTimestampUsec: 1700003600000000,
      labels: [{ name: 'Home' }, { name: 'Errands' }],
      listContent: [
        { text: 'Oat milk', isChecked: true },
        { text: 'Apples', isChecked: false },
      ],
      attachments: [{ filePath: 'receipt.jpg', mimetype: 'image/jpeg' }],
      annotations: [{ url: 'https://example.com/recipe' }],
    };

    expect(isKeepNoteJson(raw)).toBe(true);
    const parsed = parseKeepNote(raw);
    expect(parsed).not.toBeNull();
    expect(parsed!.title).toBe('Weekend groceries');
    expect(parsed!.color).toBe('blue');
    expect(parsed!.pinnedAt).toBe(1700000000000);
    expect(parsed!.editedAt).toBe(1700003600000);
    expect(parsed!.tags).toEqual(['Home', 'Errands']);
    expect(parsed!.hasChecklist).toBe(true);
    expect(parsed!.attachments).toEqual([{ filePath: 'receipt.jpg', mimetype: 'image/jpeg' }]);

    const taskList = parsed!.content.content?.find((n) => n.type === 'taskList');
    expect(taskList?.content).toHaveLength(2);
    expect(taskList?.content?.[0].attrs).toEqual({ checked: true });
    expect(taskList?.content?.[1].attrs).toEqual({ checked: false });

    const id1 = await keepCardId('v1', parsed!.dedupSeed);
    const id2 = await keepCardId('v1', parsed!.dedupSeed);
    expect(id1).toBe(id2);
    expect(id1.startsWith('keep-')).toBe(true);
  });

  it('rejects non-Keep JSON and maps Keep color names accurately', () => {
    expect(isKeepNoteJson({ hello: 'world' })).toBe(false);
    expect(mapKeepColor('DEFAULT')).toBeUndefined();
    expect(mapKeepColor('CORAL')).toBe('red');
    expect(mapKeepColor('SAGE')).toBe('green');
    expect(mapKeepColor('DUSK')).toBe('purple');
  });
});
