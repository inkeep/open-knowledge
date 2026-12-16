import {
  fileActionsByPath,
  type PathKind,
} from '../../server/src/file-actions-by-path.test-helper.ts';

export async function moveItemThroughV1(
  origin: string,
  target: { kind: PathKind; fromPath: string; toPath: string; summary?: string },
  headers?: HeadersInit,
): Promise<Response> {
  return perform(origin, (actions) => actions.move(target), headers);
}

export async function deleteItemThroughV1(
  origin: string,
  target: { kind: PathKind; path: string; permanent?: boolean },
  headers?: HeadersInit,
): Promise<Response> {
  return perform(origin, (actions) => actions.delete(target), headers);
}

async function perform(
  origin: string,
  action: (actions: ReturnType<typeof fileActionsByPath>) => Promise<unknown>,
  headers?: HeadersInit,
): Promise<Response> {
  let response: Response | undefined;
  const actions = fileActionsByPath(async (method, path, body) => {
    const named = new Headers(headers);
    named.set('openknowledge-connection-type', 'cli');
    named.set('content-type', 'application/json');
    response = await fetch(`${origin}/v1/brains/local/${path}`, {
      method,
      headers: named,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: await response.clone().json() };
  });
  await action(actions);
  if (response === undefined) throw new Error('A versioned file action must send a request.');
  return response;
}
