import { posix } from 'node:path';
import { type FsStat, OverlayFs, type OverlayFsOptions } from 'just-bash';

export interface BashReadScope {
  allows(path: string, directory: boolean): boolean;
  observed(path: string, directory: boolean): void;
}

class ReadScopeRefusedError extends Error {
  constructor(path: string) {
    super(`ENOENT: no such file or directory, '${path}'`);
  }
}

export class ReadScopedOverlayFs extends OverlayFs {
  private readonly scope: BashReadScope;

  constructor(options: OverlayFsOptions, scope: BashReadScope) {
    super(options);
    this.scope = scope;
  }

  private relativePath(path: string): string | null {
    const relative = posix.relative(
      this.getMountPoint(),
      posix.resolve(this.getMountPoint(), path),
    );
    return relative === '..' || relative.startsWith('../') ? null : relative;
  }

  private allowed(path: string, directory: boolean): boolean {
    const relative = this.relativePath(path);
    return relative === null || this.scope.allows(relative, directory);
  }

  private observe(path: string, directory: boolean): void {
    const relative = this.relativePath(path);
    if (relative !== null) this.scope.observed(relative, directory);
  }

  private assertAllowed(path: string, directory: boolean): void {
    if (!this.allowed(path, directory)) throw new ReadScopeRefusedError(path);
  }

  private async read<T>(path: string, work: () => Promise<T>): Promise<T> {
    this.assertAllowed(path, false);
    const result = await work();
    this.assertAllowed(path, false);
    this.observe(path, false);
    return result;
  }

  override readFile(...args: Parameters<OverlayFs['readFile']>) {
    return this.read(args[0], () => super.readFile(...args));
  }

  override readFileBytes(...args: Parameters<OverlayFs['readFileBytes']>) {
    return this.read(args[0], () => super.readFileBytes(...args));
  }

  override readFileBuffer(...args: Parameters<OverlayFs['readFileBuffer']>) {
    return this.read(args[0], () => super.readFileBuffer(...args));
  }

  private async readStat(path: string, work: () => Promise<FsStat>): Promise<FsStat> {
    if (!this.allowed(path, false) && !this.allowed(path, true))
      throw new ReadScopeRefusedError(path);
    const result = await work();
    this.assertAllowed(path, result.isDirectory);
    this.observe(path, result.isDirectory);
    return result;
  }

  override stat(...args: Parameters<OverlayFs['stat']>) {
    return this.readStat(args[0], () => super.stat(...args));
  }

  override lstat(...args: Parameters<OverlayFs['lstat']>) {
    return this.readStat(args[0], () => super.lstat(...args));
  }

  override async exists(path: string): Promise<boolean> {
    try {
      await this.stat(path);
      return true;
    } catch (error) {
      if (
        error instanceof ReadScopeRefusedError ||
        (error instanceof Error && error.message.startsWith('ENOENT:'))
      )
        return false;
      throw error;
    }
  }

  override async readdirWithFileTypes(path: string): ReturnType<OverlayFs['readdirWithFileTypes']> {
    this.assertAllowed(path, true);
    const entries = await super.readdirWithFileTypes(path);
    this.assertAllowed(path, true);
    this.observe(path, true);
    return entries.filter((entry) => {
      const child = posix.join(path, entry.name);
      if (!this.allowed(child, entry.isDirectory)) return false;
      this.observe(child, entry.isDirectory);
      return true;
    });
  }

  override async readdir(path: string): Promise<string[]> {
    return (await this.readdirWithFileTypes(path)).map((entry) => entry.name);
  }

  override readlink(path: string) {
    return this.read(path, () => super.readlink(path));
  }

  override async realpath(path: string): Promise<string> {
    const entry = await this.stat(path);
    const result = await super.realpath(path);
    this.assertAllowed(path, entry.isDirectory);
    this.observe(path, entry.isDirectory);
    return result;
  }

  override getAllPaths(): string[] {
    return [];
  }
}
