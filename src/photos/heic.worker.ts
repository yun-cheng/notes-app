import { renderHeic, type RenderedHeic } from './heicDecode';

export interface HeicJob {
  id: number;
  file: Blob;
  maxEdge: number | null;
  quality: number;
}

export interface HeicAnswer {
  id: number;
  done?: RenderedHeic;
  error?: string;
}

// One at a time: each holds a whole photo's pixels.
let last: Promise<void> = Promise.resolve();
self.onmessage = ({ data: { id, file, maxEdge, quality } }: MessageEvent<HeicJob>) => {
  last = last
    .then(() =>
      renderHeic(file, maxEdge, quality).then(
        (done) => self.postMessage({ id, done } satisfies HeicAnswer),
        (err: unknown) => self.postMessage({ id, error: err instanceof Error ? err.message : 'That HEIC photo couldn’t be read.' } satisfies HeicAnswer),
      ),
    )
    .catch(() => undefined);
};
