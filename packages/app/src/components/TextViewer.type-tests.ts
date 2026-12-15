import type { ComponentProps } from 'react';
import type { TextViewer } from './TextViewer';

declare function textViewer(props: ComponentProps<typeof TextViewer>): void;

textViewer({
  assetPath: 'notes/log.txt',
  liveDocName: 'notes/log',
  fileName: 'log.txt',
  extension: 'txt',
});
textViewer({
  assetPath: 'notes/log.txt',
  fileName: 'log.txt',
  extension: 'txt',
  onChange: () => {},
  initialDraft: null,
});

// @ts-expect-error -- a live page shows the file on disk, so it cannot take edits.
textViewer({
  assetPath: 'notes/log.txt',
  liveDocName: 'notes/log',
  fileName: 'log.txt',
  extension: 'txt',
  onChange: () => {},
});

// @ts-expect-error -- a live page shows the file on disk, so it cannot start from a draft.
textViewer({
  assetPath: 'notes/log.txt',
  liveDocName: 'notes/log',
  fileName: 'log.txt',
  extension: 'txt',
  initialDraft: 'draft',
});
