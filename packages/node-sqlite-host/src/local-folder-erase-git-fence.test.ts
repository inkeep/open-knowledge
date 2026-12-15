import { execFileSync } from 'node:child_process';
import { expect, test } from 'vitest';
import { call, fileActions, makeFolderHostSandbox } from './folder-host-rig.test-helper.ts';

function gitIn(folder: string, ...args: string[]): string {
  return execFileSync(
    'git',
    [
      '-c',
      'core.excludesFile=/dev/null',
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.com',
      ...args,
    ],
    {
      cwd: folder,
      encoding: 'utf8',
      stdio: 'pipe',
      env: {
        ...Object.fromEntries(
          Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')),
        ),
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_NOSYSTEM: '1',
      },
    },
  );
}

test('a due folder is erased while an unrelated Git merge conflict leaves the brain unsettled', async () => {
  const sandbox = await makeFolderHostSandbox(
    { 'main.md': 'one\n', 'old/a.md': '# A\n' },
    'ok-erase-git-fence-',
  );
  try {
    const git = (...args: string[]) => gitIn(sandbox.folder, ...args);
    git('init', '-q', '-b', 'main');
    git('add', '-A');
    git('commit', '-q', '-m', 'start');
    git('checkout', '-q', '-b', 'feature');
    await sandbox.write('main.md', 'feature\n');
    git('commit', '-q', '-am', 'feature');
    git('checkout', '-q', 'main');
    await sandbox.write('main.md', 'main\n');
    git('commit', '-q', '-am', 'main');
    const host = await sandbox.start();
    await host.opening;
    expect(await host.settleProjection(10_000)).toBe(true);
    const db = host.localBrain.project.db;
    const folderId = (
      await db.query<{ folder_id: string }>("SELECT folder_id FROM folders WHERE name = 'old'", [])
    ).rows[0]?.folder_id;
    const deleted = await fileActions(host).delete({ kind: 'folder', path: 'old' });
    expect(deleted.status).toBe(200);
    expect(await host.settleProjection(10_000)).toBe(true);

    expect(() => git('merge', '-q', 'feature')).toThrow();
    expect((await host.localBrain.files.reconcile()).fenced?.reasons).toContain('MERGE_HEAD');
    expect(await call(host, 'DELETE', 'trash')).toMatchObject({
      status: 200,
      body: { removed: 1 },
    });
    expect(await host.localBrain.files.unsettledReason()).toBe('git-operation');
    host.localBrain.eraser.wake();
    await host.localBrain.eraser.idle();
    const folderRows = async () =>
      Number(
        (
          await db.query<{ n: number }>('SELECT COUNT(*) AS n FROM folders WHERE folder_id = ?', [
            folderId,
          ])
        ).rows[0]?.n,
      );
    expect(await folderRows()).toBe(0);
    expect(await host.localBrain.files.unsettledReason()).toBe('git-operation');
  } finally {
    await sandbox.close();
  }
}, 60_000);
