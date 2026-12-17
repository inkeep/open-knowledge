export const LEGACY_EXEC_NAME = 'docName';

export interface EnrichedPath {
  readonly path: string;
  readonly [LEGACY_EXEC_NAME]: string;
  readonly version?: string;
  readonly title?: string;
  readonly frontmatter?: Record<string, unknown>;
  readonly backlinkCount?: number;
  readonly backlinks?: readonly string[];
}
