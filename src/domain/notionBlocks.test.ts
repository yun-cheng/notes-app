import { describe, expect, it } from 'vitest';
import { extractNotionPageMeta, notionBlocksToDoc, notionCardId } from './notionBlocks';

describe('notionBlocks', () => {
  it('converts rich text, headings, grouped checklists, code blocks, callouts, and media refs', async () => {
    const { content, media } = notionBlocksToDoc([
      {
        id: '1',
        type: 'heading_1',
        heading_1: { rich_text: [{ plain_text: 'Launch Plan' }] },
      },
      {
        id: '2',
        type: 'paragraph',
        paragraph: {
          rich_text: [
            { plain_text: 'Read ', annotations: {} },
            { plain_text: 'spec', annotations: { bold: true }, href: 'https://example.com/spec' },
          ],
        },
      },
      {
        id: '3',
        type: 'to_do',
        to_do: { checked: true, rich_text: [{ plain_text: 'Ship API' }] },
      },
      {
        id: '4',
        type: 'to_do',
        to_do: { checked: false, rich_text: [{ plain_text: 'Write docs' }] },
      },
      {
        id: '5',
        type: 'code',
        code: { language: 'typescript', rich_text: [{ plain_text: 'const x = 1;' }] },
      },
      {
        id: '6',
        type: 'image',
        image: {
          type: 'file',
          file: { url: 'https://prod-files-secure.s3.us-west-2.amazonaws.com/abc/diagram.png' },
          caption: [{ plain_text: 'Architecture' }],
        },
      },
    ]);

    expect(content.content?.map((n) => n.type)).toEqual(['heading', 'paragraph', 'taskList', 'codeBlock', 'paragraph']);
    const taskList = content.content![2];
    expect(taskList.content).toHaveLength(2);
    expect(taskList.content![0].attrs).toEqual({ checked: true });
    expect(media).toEqual([
      {
        url: 'https://prod-files-secure.s3.us-west-2.amazonaws.com/abc/diagram.png',
        name: 'diagram.png',
        kind: 'photo',
      },
    ]);

    const id1 = await notionCardId('v1', '1234-5678');
    const id2 = await notionCardId('v1', '12345678');
    expect(id1).toBe(id2);
    expect(id1.startsWith('ntn-')).toBe(true);
  });

  it('extracts title and select/multi_select tags from Notion page properties', () => {
    const meta = extractNotionPageMeta({
      properties: {
        Name: { type: 'title', title: [{ plain_text: 'Q4 Roadmap' }] },
        Tags: { type: 'multi_select', multi_select: [{ name: 'Product' }, { name: 'Web' }] },
        Status: { type: 'select', select: { name: 'Active' } },
      },
    });
    expect(meta).toEqual({ title: 'Q4 Roadmap', tags: ['Product', 'Web', 'Active'] });
  });

  it('enforces TipTap code mark exclusivity and converts table rows, equations, and child pages', () => {
    const { content } = notionBlocksToDoc([
      {
        id: 'p1',
        type: 'paragraph',
        paragraph: {
          rich_text: [{ plain_text: 'API_KEY', annotations: { bold: true, code: true }, href: 'https://example.com' }],
        },
      },
      {
        id: 't1',
        type: 'table_row',
        table_row: { cells: [[{ plain_text: 'Name' }], [{ plain_text: 'Score' }]] },
      },
      {
        id: 'e1',
        type: 'equation',
        equation: { expression: 'E = mc^2' },
      },
      {
        id: 'cp1',
        type: 'child_page',
        child_page: { title: 'Subpage Notes' },
      },
    ]);
    // Inline code must never combine with bold/link marks in TipTap.
    expect(content.content?.[0].content?.[0].marks).toEqual([{ type: 'code' }]);
    expect(content.content?.[1].content?.[0].text).toBe('Name | Score');
    expect(content.content?.[2]).toEqual({ type: 'codeBlock', content: [{ type: 'text', text: 'E = mc^2' }] });
    expect(content.content?.[3].content?.[0].text).toBe('Subpage Notes');
  });
});
