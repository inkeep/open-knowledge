import { getBrainScope, subscribeBrainScope } from '@/lib/brain-scope';

export interface FilesArrival {
  readonly brainPath: string;
  readonly from: HTMLElement | null;
}

// precedent #project-scope-as-one-unit app-wide: the project a search pick opens, whose file tree takes focus once its rows render after the scope moves.
let filesArrival: FilesArrival | null = null;

export function setFilesArrival(arrival: FilesArrival | null): void {
  filesArrival = arrival;
}

export function takeFilesArrivalFocus(focus: () => boolean): void {
  const arrival = filesArrival;
  if (arrival === null || arrival.brainPath !== getBrainScope().brainPath) return;
  const active = document.activeElement;
  if (active !== null && active !== document.body && active !== arrival.from) {
    filesArrival = null;
    return;
  }
  if (focus()) filesArrival = null;
}

subscribeBrainScope(() => {
  if (filesArrival !== null && filesArrival.brainPath !== getBrainScope().brainPath) {
    filesArrival = null;
  }
});
