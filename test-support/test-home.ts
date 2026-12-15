import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestProject } from 'vitest/node';

declare module 'vitest' {
  export interface ProvidedContext {
    okTestHome?: string;
    okLaunchingHome?: string;
  }
}

interface RunHome {
  readonly home: string;
  readonly launchingHome: string;
  projects: number;
}

const RUN_HOME = Symbol.for('ok.test.runHome');

const runs = globalThis as { [RUN_HOME]?: RunHome };

export default function provideTestHome(project: TestProject): () => void {
  const run = runs[RUN_HOME] ?? {
    home: realpathSync(mkdtempSync(join(tmpdir(), 'ok-test-home-'))),
    launchingHome: homedir(),
    projects: 0,
  };
  runs[RUN_HOME] = run;
  run.projects += 1;
  project.provide('okTestHome', run.home);
  project.provide('okLaunchingHome', run.launchingHome);
  return () => {
    run.projects -= 1;
    if (run.projects > 0) return;
    delete runs[RUN_HOME];
    rmSync(run.home, { recursive: true, force: true });
  };
}
