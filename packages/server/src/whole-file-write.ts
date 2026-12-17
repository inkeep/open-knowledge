import * as z from 'zod';

export const WHOLE_FILE_WRITE_FIELDS = {
  documentPath: z.string().min(1),
  markdown: z.string(),
};
