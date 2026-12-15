import { z } from 'zod';
import npmJsonFixture from './npm-json.test-fixture.json';

export const npmOutputs = z
  .array(
    z.object({
      npmVersion: z.string().regex(/^\d+\.\d+\.\d+$/),
      pack: z.unknown(),
      publicationTimes: z.unknown(),
    }),
  )
  .parse(npmJsonFixture);
