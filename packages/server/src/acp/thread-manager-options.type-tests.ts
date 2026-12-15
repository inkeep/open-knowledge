import type { DocExtensions } from '../doc-extensions.ts';
import type { LocalApiDispatch } from '../http/local-api-dispatch.ts';
import type { AcpDocumentWriter } from './document-write.ts';
import type { AcpThreadManagerOptions } from './thread-manager.ts';

declare const brainCommon: Omit<
  Extract<AcpThreadManagerOptions, { attachmentSources: 'project' }>,
  'attachmentSources' | 'docExtensions' | 'localApi' | 'writeDocument'
>;
declare const embeddedCommon: Omit<
  Extract<AcpThreadManagerOptions, { attachmentSources: 'embedded' }>,
  'attachmentSources' | 'hostFileAccess'
>;
declare const docExtensions: DocExtensions;
declare const localApi: LocalApiDispatch;
declare const writeDocument: AcpDocumentWriter;
declare function acceptOptions(options: AcpThreadManagerOptions): void;

// @ts-expect-error — project attachment sources require their project's DocExtensions owner
acceptOptions({ ...brainCommon, attachmentSources: 'project' });

acceptOptions({ ...brainCommon, attachmentSources: 'project', docExtensions });
acceptOptions({ ...brainCommon, attachmentSources: 'project', docExtensions, localApi });
acceptOptions({ ...brainCommon, attachmentSources: 'project', docExtensions, writeDocument });

// @ts-expect-error — project documents are written through localApi or writeDocument, never both
acceptOptions({
  ...brainCommon,
  attachmentSources: 'project',
  docExtensions,
  localApi,
  writeDocument,
});
acceptOptions({ ...embeddedCommon, attachmentSources: 'embedded', hostFileAccess: false });

// @ts-expect-error — embedded attachment sources cannot receive a project catalog owner
acceptOptions({
  ...embeddedCommon,
  attachmentSources: 'embedded',
  hostFileAccess: false,
  docExtensions,
});

// @ts-expect-error — embedded attachment sources cannot advertise host filesystem access
acceptOptions({ ...embeddedCommon, attachmentSources: 'embedded', hostFileAccess: true });
