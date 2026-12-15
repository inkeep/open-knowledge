import type { WriterCredit } from '../public-api/schemas.ts';
import type { ShadowContributor } from '../shadow-repo-layout.ts';

export type { ShadowContributor };

export interface TimelineRename {
  from: string;
  to: string;
}

export interface TimelineEntry {
  version: string;
  previousVersion: string | null;
  startedAt: string;
  endedAt: string;
  rename: TimelineRename | null;
  contributors: readonly [WriterCredit, ...WriterCredit[]];
  summaries: string[];
}
