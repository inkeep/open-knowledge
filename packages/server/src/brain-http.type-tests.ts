import { problem } from './brain-http.ts';

void problem(429, 'urn:openknowledge:error:rate-limited', 'Too many upload requests.');
void problem(
  400,
  'urn:openknowledge:error:content-mismatch',
  'Uploaded bytes did not match the declared hash.',
);

// @ts-expect-error -- problem() takes the registered URN, never the bare kebab tail it used to concatenate.
void problem(429, 'rate-limited', 'Too many upload requests.');

// @ts-expect-error -- an unregistered URN reaches the reader as a generic toast, so it must not compile.
void problem(400, 'urn:openknowledge:error:no-such-refusal', 'Unregistered refusal.');

// @ts-expect-error -- a status outside HttpErrorStatus is not a problem status.
void problem(999, 'urn:openknowledge:error:rate-limited', 'Too many upload requests.');
