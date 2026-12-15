import { z } from 'zod';

export const LOCAL_IMPORT_PROGRESS_FILE = 'import-progress.json';

export const LOCAL_IMPORT_PROGRESS_STALE_MS = 60_000;

export const LocalImportProgressSchema = z.object({
  phase: z.enum(['scanning', 'importing', 'verifying', 'activating']),
  done: z.number().int().nonnegative(),
  total: z.number().int().nonnegative(),
});

export type LocalImportProgress = Readonly<z.infer<typeof LocalImportProgressSchema>>;

export const LocalImportProgressRecordSchema = z.strictObject({
  formatVersion: z.literal(1),
  pid: z.number().int().positive(),
  ...LocalImportProgressSchema.shape,
  startedAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
});

export type LocalImportProgressRecord = z.infer<typeof LocalImportProgressRecordSchema>;

export function parseLocalImportProgress(raw: string): LocalImportProgressRecord | null {
  try {
    const parsed = LocalImportProgressRecordSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export function isLocalImportProgressFresh(
  record: LocalImportProgressRecord,
  now: number,
  staleMs = LOCAL_IMPORT_PROGRESS_STALE_MS,
): boolean {
  return now - record.updatedAt <= staleMs;
}

export const START_ERROR_MARKER = 'OK_START_ERROR ';

export const LOCAL_BRAIN_OPEN_ERROR_CODES = {
  converted: 'brain-converted',
  databaseMissing: 'brain-database-missing',
  folderCopy: 'brain-folder-copy',
  importCheckFailed: 'import-check-failed',
  newerRelease: 'folder-newer-release',
  openElsewhere: 'brain-open-elsewhere',
} as const;

const BRAIN_OPEN_REFUSAL_CODES = [
  'brain-from-earlier-version',
  'converged-brain-unreadable',
  'brain-database-damaged',
  'brain-rebuild-deferred',
  'folder-sync-paused',
  'unsafe-brain-metadata',
  'unreadable-brain-metadata',
  'unsupported-project-filesystem',
] as const;

export type BrainOpenRefusalCode = (typeof BRAIN_OPEN_REFUSAL_CODES)[number];

export function isBrainOpenRefusalCode(code: unknown): code is BrainOpenRefusalCode {
  return BRAIN_OPEN_REFUSAL_CODES.some((refusal) => refusal === code);
}

export function isBrainOpenRefusedError(
  error: unknown,
): error is Error & { readonly code: BrainOpenRefusalCode } {
  return error instanceof Error && 'code' in error && isBrainOpenRefusalCode(error.code);
}

export const conversionNoticeFields = {
  state: z.enum(['converting', 'converted']),
  projectUrl: z.string().min(1),
};

export type CloudConversionNotice = z.infer<z.ZodObject<typeof conversionNoticeFields>>;

export function cloudMoveMessage(subject: string, conversion: CloudConversionNotice): string {
  return conversion.state === 'converted'
    ? `${subject} moved to OpenKnowledge Cloud: ${conversion.projectUrl}`
    : `${subject} is moving to OpenKnowledge Cloud (${conversion.projectUrl}); it is unavailable until the move finishes.`;
}

export function cloudMoveRefusalLines(conversion: CloudConversionNotice): string[] {
  return conversion.state === 'converted'
    ? [
        'This brain moved to OpenKnowledge Cloud, so it no longer starts as a local brain.',
        `Open it in the cloud: ${conversion.projectUrl}`,
      ]
    : [
        'This brain is being moved to OpenKnowledge Cloud, so it cannot start as a local brain right now.',
        `Cloud brain: ${conversion.projectUrl}`,
        'Wait for the move to finish in the OpenKnowledge app, or stop the move there.',
      ];
}

const StartErrorMarkerSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('project-database-missing'),
    databasePath: z.string().min(1),
  }),
  z.strictObject({
    kind: z.enum(['project-folder-copy', 'project-open-elsewhere', 'project-open-refused']),
    message: z.string().min(1),
  }),
  z.strictObject({
    kind: z.literal('project-converted'),
    conversion: z.strictObject(conversionNoticeFields),
  }),
]);

export type StartErrorMarker = z.infer<typeof StartErrorMarkerSchema>;

export function formatStartErrorMarker(marker: StartErrorMarker): string {
  return `${START_ERROR_MARKER}${JSON.stringify(marker)}\n`;
}

export function findStartErrorMarker(output: string): StartErrorMarker | null {
  let found: StartErrorMarker | null = null;
  for (const line of output.split('\n')) {
    const start = line.indexOf(START_ERROR_MARKER);
    if (start < 0) continue;
    try {
      const parsed = StartErrorMarkerSchema.safeParse(
        JSON.parse(line.slice(start + START_ERROR_MARKER.length)),
      );
      if (parsed.success) found = parsed.data;
    } catch {}
  }
  return found;
}
