import { defineConfig } from 'vitest/config';
import { BaseSequencer, type TestSpecification } from 'vitest/node';
import fixture from '../read-declarations/vitest.read-declarations-fixture.config.ts';

class InPathOrder extends BaseSequencer {
  override async sort(files: TestSpecification[]): Promise<TestSpecification[]> {
    return [...files].sort((left, right) => left.moduleId.localeCompare(right.moduleId));
  }
}

export default defineConfig({
  ...fixture,
  test: { ...fixture.test, isolate: false, sequence: { sequencer: InPathOrder } },
});
