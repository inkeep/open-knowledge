import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createConformanceContext } from './context.ts';
import { EXPECTATIONS } from './expectations/index.ts';
import type {
  CapabilityProfile,
  ConformanceBox,
  ConformanceContext,
  Expectation,
} from './types.ts';

const BOOT_TIMEOUT_MS = 30_000;

export interface RegisterConformanceSuiteOptions {
  readonly backendLabel: string;
  makeBox(): Promise<ConformanceBox>;
  readonly expectedProfile: CapabilityProfile;
  readonly expectations?: readonly Expectation[];
}

function engagesProfile(expectation: Expectation, profile: CapabilityProfile): boolean {
  return expectation.kind === 'universal' || expectation.engages(profile);
}

export function registerConformanceSuite(options: RegisterConformanceSuiteOptions): void {
  const { backendLabel, makeBox, expectedProfile, expectations = EXPECTATIONS } = options;
  const engagedById = new Map<string, boolean>();

  describe(`storage conformance (${backendLabel})`, () => {
    let box: ConformanceBox;
    let ctx: ConformanceContext;
    let profile: CapabilityProfile;

    beforeAll(async () => {
      box = await makeBox();
      profile = box.profile;
      ctx = createConformanceContext(box.transport, profile, box.probes);
    }, BOOT_TIMEOUT_MS);

    afterAll(async () => {
      await box?.stop();
    }, BOOT_TIMEOUT_MS);

    it('declares the capability profile its seams and HTTP surface carry', () => {
      expect(profile).toStrictEqual(expectedProfile);
    });

    for (const expectation of expectations) {
      it(expectation.id, async () => {
        const engaged = engagesProfile(expectation, profile);
        engagedById.set(expectation.id, engaged);

        await expect(runExpectationBody(expectation, ctx, engaged)).resolves.toBeUndefined();
      });
    }

    it('records each expectation engaging exactly as its declared capability rule says', () => {
      for (const expectation of expectations) {
        expect(
          engagedById.get(expectation.id),
          `expectation "${expectation.id}" ran on the ${backendLabel} and engaged as its declared rule says`,
        ).toBe(engagesProfile(expectation, expectedProfile));
      }
    });
  });
}

async function runExpectationBody(
  expectation: Expectation,
  ctx: ConformanceContext,
  engaged: boolean,
): Promise<void> {
  if (expectation.kind === 'universal') {
    await expectation.run(ctx);
  } else if (engaged) {
    await expectation.whenEngaged(ctx);
  } else {
    await expectation.whenStoodDown(ctx);
  }
}

export async function runExpectationProgrammatic(
  expectation: Expectation,
  ctx: ConformanceContext,
  profile: CapabilityProfile,
): Promise<{ readonly engaged: boolean; readonly failure?: unknown }> {
  const engaged = engagesProfile(expectation, profile);
  try {
    await runExpectationBody(expectation, ctx, engaged);
    return { engaged };
  } catch (failure) {
    return { engaged, failure };
  }
}
