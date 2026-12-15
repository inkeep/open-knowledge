import type { ProblemType } from '../schemas/api/_envelope.ts';
import type { PublicApiHeader } from './define.ts';

export const BRAIN_ID_HEADER = 'openknowledge-brain-id';
export const BRAIN_ID_QUERY_PARAM = 'openknowledge-brain-id';
export const BRAIN_MISMATCH_STATUS = 421;
export const BRAIN_MISMATCH_PROBLEM_TYPE =
  'urn:openknowledge:error:brain-mismatch' satisfies ProblemType;

export const BRAIN_ID_PARAMETER: PublicApiHeader = {
  name: BRAIN_ID_HEADER,
  description:
    'The ID of the brain you mean to reach. If this server serves a different brain, it answers `421` and nothing runs.',
};
