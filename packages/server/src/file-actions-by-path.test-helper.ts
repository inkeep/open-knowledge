export interface SentFileAction {
  readonly status: number;
  readonly body: ReturnType<typeof JSON.parse>;
}

export type FileActionSend = (
  method: string,
  path: string,
  body?: unknown,
) => Promise<SentFileAction>;

export type PathKind = 'file' | 'folder' | 'asset';

export interface Located {
  readonly segment: 'documents' | 'folders' | 'assets' | 'symlinks';
  readonly id: string;
}

function namesNothing(answer: SentFileAction): boolean {
  const data = answer.body?.data;
  if (answer.status === 404) return typeof data?.resource === 'string' && data.resource !== 'brain';
  return answer.status === 400 && data?.reason === 'reserved_name';
}

function absence(lookup: string, answer: SentFileAction): SentFileAction {
  if (namesNothing(answer)) return answer;
  throw new Error(`GET ${lookup} answered ${answer.status}: ${JSON.stringify(answer.body)}`);
}

function isLocated(found: Located | SentFileAction): found is Located {
  return 'segment' in found;
}

function parentOf(path: string): string {
  const at = path.lastIndexOf('/');
  return at < 0 ? '' : path.slice(0, at);
}

function query(values: Readonly<Record<string, string | boolean | undefined>>): string {
  const entries = Object.entries(values).flatMap(([key, value]) =>
    value === undefined || value === false ? [] : [[key, String(value)]],
  );
  return entries.length === 0 ? '' : `?${new URLSearchParams(entries)}`;
}

export function fileActionsByPath(send: FileActionSend) {
  const listed = async (path: string, kind: 'asset' | 'symlink') => {
    const folderPath = parentOf(path);
    const lookup = `files${query({ kind, limit: '5000', ...(folderPath === '' ? {} : { folderPath }) })}`;
    const answer = await send('GET', lookup);
    if (answer.status !== 200) {
      absence(lookup, answer);
      return undefined;
    }
    const items = answer.body.items as readonly { readonly id: string; readonly path: string }[];
    return items.find((item) => item.path === path)?.id;
  };

  const lookedUp = async (
    segment: 'documents' | 'folders',
    path: string,
  ): Promise<Located | SentFileAction> => {
    const lookup = `${segment}/lookup${query({ path })}`;
    const answer = await send('GET', lookup);
    return answer.status === 200 ? { segment, id: answer.body.id } : absence(lookup, answer);
  };

  const documentAt = async (path: string): Promise<Located | SentFileAction> => {
    const named = await lookedUp('documents', path);
    if (isLocated(named) || /\.[^/]+$/.test(path)) return named;
    for (const suffix of ['.md', '.mdx']) {
      const found = await lookedUp('documents', `${path}${suffix}`);
      if (isLocated(found)) return found;
    }
    return named;
  };

  const find = async (kind: PathKind, path: string): Promise<Located | SentFileAction> => {
    const symlinkId = await listed(path, 'symlink');
    if (symlinkId !== undefined) return { segment: 'symlinks', id: symlinkId };
    if (kind === 'folder') return lookedUp('folders', path);
    if (kind === 'asset') {
      const id = await listed(path, 'asset');
      if (id !== undefined) return { segment: 'assets', id };
    }
    return documentAt(path);
  };

  const locate = async (kind: PathKind, path: string): Promise<Located | undefined> => {
    const found = await find(kind, path);
    return isLocated(found) ? found : undefined;
  };

  const at = (located: Located) => `${located.segment}/${encodeURIComponent(located.id)}`;

  const actionRoute = (located: Located, path: string, action: string) => {
    if (located.segment === 'symlinks')
      throw new Error(`${path} is a link, and no route can ${action} a link`);
    return at(located);
  };

  return {
    locate,
    async delete(target: {
      readonly kind: PathKind;
      readonly path: string;
      readonly permanent?: boolean;
      readonly includeDeleted?: boolean;
    }): Promise<SentFileAction> {
      const found = await find(target.kind, target.path);
      if (!isLocated(found)) return found;
      return send(
        'DELETE',
        `${at(found)}${query({ permanent: target.permanent, includeDeleted: target.includeDeleted })}`,
      );
    },
    async move(target: {
      readonly kind: PathKind;
      readonly fromPath: string;
      readonly toPath: string;
      readonly summary?: string;
      readonly includeMoved?: boolean;
    }): Promise<SentFileAction> {
      const found = await find(target.kind, target.fromPath);
      if (!isLocated(found)) return found;
      return send(
        'POST',
        `${actionRoute(found, target.fromPath, 'move')}/move${query({ includeMoved: target.includeMoved })}`,
        {
          path: target.toPath,
          ...(target.summary === undefined ? {} : { summary: target.summary }),
        },
      );
    },
    async duplicate(target: {
      readonly kind: PathKind;
      readonly path: string;
    }): Promise<SentFileAction> {
      const found = await find(target.kind, target.path);
      if (!isLocated(found)) return found;
      return send('POST', `${actionRoute(found, target.path, 'copy')}/duplicate`, {});
    },
    createFolder(target: { readonly path: string }): Promise<SentFileAction> {
      return send('POST', 'folders', target);
    },
  };
}
