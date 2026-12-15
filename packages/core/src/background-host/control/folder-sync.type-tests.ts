import { expectTypeOf } from 'vitest';
import type { z } from 'zod';
import type { CreateBrainFromFolderReplySchema, FolderSyncReply } from './folder-sync.ts';

expectTypeOf<FolderSyncReply>().toExtend<z.input<typeof CreateBrainFromFolderReplySchema>>();
