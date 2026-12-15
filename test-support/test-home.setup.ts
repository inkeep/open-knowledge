import { inject } from 'vitest';
import { installTestAccountHome } from './test-account-home.test-helper.ts';
import type {} from './test-home.ts';
import { testHomeEnvironment } from './test-home-environment.test-helper.ts';

const home = inject('okTestHome');
if (home === undefined) {
  throw new Error(
    'test-support/test-home.setup.ts needs test-support/test-home.ts as a global setup of this project, which provides the run home; without it HOME would point nowhere',
  );
}
installTestAccountHome(home);
Object.assign(
  process.env,
  testHomeEnvironment({ home, environment: process.env, launchingHome: inject('okLaunchingHome') }),
);
