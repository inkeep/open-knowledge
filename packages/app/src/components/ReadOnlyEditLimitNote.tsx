import { Trans } from '@lingui/react/macro';
import { Lock } from 'lucide-react';
import type { ReactNode } from 'react';
import { renderEntityName } from '@/components/entity-name';
import { formatLocalizedFileSize } from '@/lib/byte-size';

interface ReadOnlyNoteProps {
  testId: string;
  role?: 'status';
  children: ReactNode;
}

export function ReadOnlyNote({ testId, role, children }: ReadOnlyNoteProps) {
  return (
    <p
      role={role}
      data-testid={testId}
      className="flex shrink-0 items-center gap-1.5 border-b bg-background px-3 py-1.5 text-muted-foreground text-xs"
    >
      <Lock aria-hidden="true" className="size-3.5 shrink-0" />
      <span className="min-w-0 break-words">{children}</span>
    </p>
  );
}

interface ReadOnlyEditLimitNoteProps {
  fileName: string;
  size: number | undefined;
  limit: number;
}

export function ReadOnlyEditLimitNote({
  fileName: storedName,
  size,
  limit,
}: ReadOnlyEditLimitNoteProps) {
  const fileName = renderEntityName(storedName);
  const fileSize = size === undefined ? '' : formatLocalizedFileSize(size);
  const editLimit = formatLocalizedFileSize(limit);
  return (
    <ReadOnlyNote testId="read-only-edit-limit-note">
      {size === undefined ? (
        <Trans>
          Read-only: {fileName} is over the {editLimit} limit for editing. Make the file smaller to
          edit it here.
        </Trans>
      ) : (
        <Trans>
          Read-only: {fileName} is {fileSize}, over the {editLimit} limit for editing. Make the file
          smaller to edit it here.
        </Trans>
      )}
    </ReadOnlyNote>
  );
}
