export type PairedIntakeDetectionMode = 'detect' | 'suppress';

interface PairedIntakeDetectionEntry {
  mode: PairedIntakeDetectionMode;
  why: string;
}

export const PAIRED_INTAKE_DETECTION: Record<string, PairedIntakeDetectionEntry> = {
  'agent-write': {
    mode: 'detect',
    why: 'An agent write can race un-propagated WYSIWYG content; the pre-write baseline excludes the write itself, so only a never-propagated keystroke trips.',
  },
  'agent-undo': {
    mode: 'detect',
    why: 'The Observer-B agent-undo derive; the pre-undo baseline excludes the undo’s own removal, so only a never-propagated keystroke trips.',
  },
  'file-watcher': {
    mode: 'detect',
    why: 'An external disk write overwriting a dirty open doc drops un-propagated content; the pre-write baseline excludes the incoming change itself.',
  },
  'committed-publication': {
    mode: 'detect',
    why: 'Store hosts publish two producers into an open doc under this origin. An outside change on the folder host is the same intake as the file watcher and drops un-propagated content the same way, so the loss observer around that publish runs only while this entry is detect. An exec-committed write, on the folder host or on Cloud, runs without the observer, because it publishes only when holdsPendingFragmentContent finds no un-propagated content, the content the observer watches for.',
  },
  'rollback-apply': {
    mode: 'suppress',
    why: 'An explicit restore of a historical version; discarding the current state is the user intent, and that state stays a timeline version.',
  },
  'staged-derive': {
    mode: 'suppress',
    why: 'Derives the rendered body of a committed command on a detached copy of the open document, which no editor holds; the copy is skipped whenever the open document still holds un-propagated WYSIWYG content.',
  },
};

export const RESERVED_PAIRED_INTAKE_DETECTION: Record<string, PairedIntakeDetectionEntry> = {
  'machine-merge': {
    mode: 'detect',
    why: 'Reserved for the conflict spec: a machine merge landing into a dirty doc can drop un-propagated content; classified detect ahead of the constant.',
  },
};

export function pairedIntakeDetectionMode(
  originContextOrigin: string,
): PairedIntakeDetectionMode | undefined {
  return PAIRED_INTAKE_DETECTION[originContextOrigin]?.mode;
}

export function shouldRunPairedIntakeDetection(originContextOrigin: string): boolean {
  return PAIRED_INTAKE_DETECTION[originContextOrigin]?.mode === 'detect';
}
