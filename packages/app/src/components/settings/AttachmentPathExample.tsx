import { attachmentFolderForDocument } from '@inkeep/openknowledge-core/asset-naming';
import { Trans } from '@lingui/react/macro';

const EXAMPLE_DOC_PATH = 'notes/meeting.md';
const EXAMPLE_FILE_NAME = 'image.png';

function exampleDestination(path: string): string {
  const folder = attachmentFolderForDocument(path, EXAMPLE_DOC_PATH);
  return folder === '' ? EXAMPLE_FILE_NAME : `${folder}/${EXAMPLE_FILE_NAME}`;
}

export function AttachmentPathExample({ path }: { path: string }) {
  const exampleDoc = EXAMPLE_DOC_PATH;
  const exampleFile = exampleDestination(path);
  return (
    <Trans>
      Example: a file added to{' '}
      <code dir="ltr" translate="no">
        {exampleDoc}
      </code>{' '}
      is saved as{' '}
      <code dir="ltr" translate="no">
        {exampleFile}
      </code>
    </Trans>
  );
}
