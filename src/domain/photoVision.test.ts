import { describe, expect, it } from 'vitest';
import { cleanLabels, parseVisionResponse, visionMatches, visionSearchText } from './photoVision';

describe('photoVision', () => {
  it('parses structured JSON wrapped in markdown fences and normalizes labels and OCR', () => {
    const parsed = parseVisionResponse({
      choices: [
        {
          message: {
            content: '```json\n{"summary": "  Red torii gates along a forest path. ", "labels": ["Torii", "shrine", "torii", "Japan"], "ocr": "  京都駅  \\n  Platform 2  "}\n```',
          },
        },
      ],
    });
    expect(parsed).toEqual({
      summary: 'Red torii gates along a forest path.',
      labels: ['Torii', 'shrine', 'Japan'],
      ocr: '京都駅\nPlatform 2',
    });
  });

  it('parses Cloudflare response strings and drops empty filler OCR values', () => {
    const parsed = parseVisionResponse({
      response: '{"summary":"Sunset over the sea","labels":["sunset","ocean","pier"],"ocr":"None"}',
    });
    expect(parsed).toEqual({
      summary: 'Sunset over the sea',
      labels: ['sunset', 'ocean', 'pier'],
      ocr: '',
    });
  });

  it('caps and deduplicates labels', () => {
    const many = Array.from({ length: 24 }, (_, i) => `label-${i}`);
    expect(cleanLabels(['Dog', 'dog', '', ...many])).toHaveLength(16);
  });

  it('matches multi-word English prefixes and CJK characters in OCR and labels', () => {
    const v = {
      summary: 'Whiteboard with Q4 launch checklist',
      labels: ['whiteboard', 'office', 'notes'],
      ocr: '京都駅\nLaunch board Q4',
      updatedAt: 1,
    };
    expect(visionSearchText(v)).toContain('whiteboard');
    expect(visionMatches(v, 'white launch')).toBe(true);
    expect(visionMatches(v, '京都')).toBe(true);
    expect(visionMatches(v, 'sunset')).toBe(false);
  });
});
