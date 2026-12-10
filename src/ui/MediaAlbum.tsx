import type { CSSProperties, ReactNode } from 'react';
import { albumLayout, shownRatio } from '../domain/photoLayout';

/**
 * Several photos and videos as an album, each whole at its own shape (`albumLayout`): in rows, all of a row at one
 * height. `tile` draws one, given where it is in the album and the style that sizes it in its row.
 */
export function MediaAlbum({ className, ratios, tile }: { className: string; ratios: readonly (number | undefined)[]; tile: (i: number, style: CSSProperties) => ReactNode }) {
  const { rows, ratios: rowRatios } = albumLayout(ratios);
  return (
    <div className={`media-collage ${className}`}>
      {rows.map((row, r) => (
        <div key={row[0]} className="media-collage__row" style={{ aspectRatio: String(rowRatios[r]) }}>
          {row.map((i) => tile(i, { flex: `${ratios[i] ? shownRatio(ratios[i]!) : 1} 1 0` }))}
        </div>
      ))}
    </div>
  );
}
