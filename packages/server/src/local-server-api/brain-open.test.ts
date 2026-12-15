import { afterAll, describe, expect, test, vi } from 'vitest';
import { createTempDirFactory } from '../../../../test-support/temp-dir.test-helper.ts';
import type { LocalBrainOpenApiDeps } from './brain-open.ts';
import { buildProcedureRig, callProcedure } from './procedure-rig.test-helper.ts';

const makeTempDir = createTempDirFactory(afterAll);

function rig(brainOpen?: LocalBrainOpenApiDeps) {
  return buildProcedureRig({
    contentDir: makeTempDir('project-open-content-'),
    skillsHome: makeTempDir('project-open-skills-'),
    ...(brainOpen === undefined ? {} : { projectOpen: brainOpen }),
  });
}

const RETRY = '/v1/local/brain-open/retry';

describe('brain open procedures', () => {
  test('a server that cannot import its brain again starts no import', async () => {
    expect(await callProcedure(rig(), RETRY, { method: 'POST', body: {} })).toMatchObject({
      status: 200,
      body: { started: false },
    });
  });

  test('the host is asked once and its answer that an import started is relayed', async () => {
    const retry = vi.fn(async () => true);

    const res = await callProcedure(rig({ retry }), RETRY, { method: 'POST', body: {} });

    expect(res).toMatchObject({ status: 200, body: { started: true } });
    expect(retry).toHaveBeenCalledOnce();
  });

  test("the host's answer that nothing started is relayed", async () => {
    const res = await callProcedure(rig({ retry: async () => false }), RETRY, {
      method: 'POST',
      body: {},
    });

    expect(res).toMatchObject({ status: 200, body: { started: false } });
  });
});
