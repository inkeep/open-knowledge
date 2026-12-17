import { errorAnswer } from './error-answer.ts';

// @ts-expect-error a cause whose data has required fields needs its data
errorAnswer('IMPORT_BATCH_CONFLICT');

// @ts-expect-error a retryable cause always sends Retry-After
errorAnswer('REQUEST_TIMEOUT');

// @ts-expect-error a cause that is never retried sends no Retry-After
errorAnswer('IMPORT_NOT_ACTIVE', { retryAfterSeconds: 5 });

// @ts-expect-error an HTTP-kind fallback names its error in data.type
errorAnswer('UNPROCESSABLE_CONTENT');

// @ts-expect-error data.type is a registered error name
errorAnswer('BAD_REQUEST', { data: { type: 'not-a-registered-name' } });

errorAnswer('IMPORT_BATCH_CONFLICT', { data: { expectedBatchNumber: 2 } });
errorAnswer('STORAGE_ERROR');
errorAnswer('STORAGE_ERROR', { retryAfterSeconds: 5 });
