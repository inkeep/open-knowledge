import * as z from 'zod';

export const StrongEtagSchema = z.string().regex(/^"[\x21\x23-\x7E\x80-\xFF]*"$/, {
  error: 'Send one strong etag exactly as read, double quotes included.',
});
