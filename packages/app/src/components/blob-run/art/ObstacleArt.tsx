import type { RunnerObstacle } from '@/components/blob-run/ok-blob-runner-logic';
import type { RunArt } from './run-art';

export type ArtSlot = 'ground-0' | 'ground-1' | 'flyer-0' | 'flyer-1' | 'hanging';

export function artSlot({ kind, id }: Pick<RunnerObstacle, 'kind' | 'id'>): ArtSlot {
  if (kind === 'hanging') return 'hanging';
  return kind === 'ground'
    ? id % 2 === 0
      ? 'ground-0'
      : 'ground-1'
    : id % 2 === 0
      ? 'flyer-0'
      : 'flyer-1';
}

export function ObstacleArt({ art }: { art: RunArt }) {
  return (
    <>
      <div data-art="ground-0">{art.ground[0]}</div>
      <div data-art="ground-1">{art.ground[1]}</div>
      <div data-art="flyer-0">{art.flyer[0]}</div>
      <div data-art="flyer-1">{art.flyer[1]}</div>
      <div data-art="hanging">{art.hanging}</div>
    </>
  );
}
