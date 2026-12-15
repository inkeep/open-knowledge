export const READ_SCOPE = {
  within: 'packages/app',
  tests: ['**/*.test.ts', '**/*.test.tsx'],
  except: [
    'per-session-um-perf.test.ts',
    'test-script-invariants.test.ts',
    'vite-worker-cachedir-isolation.test.ts',
  ],
  reads:
    'the app package.json and tsconfig, which tsx reads to load the worker modules of the servers these tests restart, those worker modules, the fixtures a few tests compare against, and the frozen document copies under tests/integration/_fixtures that the corpus and quickstart tests load; nothing else of the app package, since the tests drive those servers over the network and keep their documents in temporary directories',
  include: [
    'packages/app/package.json',
    'packages/app/tsconfig.json',
    'packages/app/tests/integration/restartable-host-worker.test-helper.ts',
    'packages/app/tests/integration/shutdown-read-barrier.test-helper.ts',
    'packages/app/tests/integration/local-kind-baseline.fixture.json',
    'packages/app/tests/stress/converged-expected-differences.json',
    'packages/app/tests/integration/_fixtures/bridge-cold-load-corpus/**',
    'packages/app/tests/integration/_fixtures/quickstart.mdx',
  ],
};
