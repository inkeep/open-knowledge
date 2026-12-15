import type { LocalApiDispatch } from '../http/local-api-dispatch.ts';
import type { AcpDocumentWriter } from './document-write.ts';
import type { AcpThreadManagerOptions } from './thread-manager.ts';

declare const brainCommon: Omit<
  Extract<AcpThreadManagerOptions, { attachmentSources: 'project' }>,
  'attachmentSources' | 'localApi' | 'writeDocument'
>;
declare const embeddedCommon: Omit<
  Extract<AcpThreadManagerOptions, { attachmentSources: 'embedded' }>,
  'attachmentSources' | 'hostFileAccess'
>;
declare const localApi: LocalApiDispatch;
declare const writeDocument: AcpDocumentWriter;
declare function acceptOptions(options: AcpThreadManagerOptions): void;

acceptOptions({ ...brainCommon, attachmentSources: 'project' });
acceptOptions({ ...brainCommon, attachmentSources: 'project', localApi });
acceptOptions({ ...brainCommon, attachmentSources: 'project', writeDocument });

// @ts-expect-error — project documents are written through localApi or writeDocument, never both
acceptOptions({
  ...brainCommon,
  attachmentSources: 'project',
  localApi,
  writeDocument,
});
acceptOptions({ ...embeddedCommon, attachmentSources: 'embedded', hostFileAccess: false });

// @ts-expect-error — embedded attachment sources cannot advertise host filesystem access
acceptOptions({ ...embeddedCommon, attachmentSources: 'embedded', hostFileAccess: true });
