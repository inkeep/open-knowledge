import { SYSTEM_WRITER_DISPLAY_NAMES } from '@inkeep/openknowledge-core';
import { SERVICE_WRITER_ID } from '@inkeep/openknowledge-core/shadow-repo-layout';

export interface WriterIdentity {
  id: string;
  name: string;
  email: string;
}

export const FILE_SYSTEM_WRITER: WriterIdentity = {
  id: 'file-system',
  name: SYSTEM_WRITER_DISPLAY_NAMES.fileSystem,
  email: 'file-system@openknowledge.local',
};

export const SERVICE_WRITER: WriterIdentity = {
  id: SERVICE_WRITER_ID,
  name: SYSTEM_WRITER_DISPLAY_NAMES.service,
  email: 'service@openknowledge.local',
};
