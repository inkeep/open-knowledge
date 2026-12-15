import { requiredGeneratedTool } from '../tools/assemble.ts';
import { ACCOUNT_GENERATED_TOOLS } from '../tools/registry.ts';
import type { V1Host } from './types.ts';

export interface AccountV1 {
  readonly servedProcedures: ReadonlySet<string>;
  fetch(request: Request): Promise<Response>;
}

function accountRoutes(): readonly { readonly procedure: string; readonly path: string }[] {
  return ACCOUNT_GENERATED_TOOLS.flatMap((name) =>
    requiredGeneratedTool(name).ops.map(({ path, route }) => ({
      procedure: path.join('.'),
      path: route.path,
    })),
  );
}

export function withAccountRoutes(host: V1Host, account: AccountV1 | undefined): V1Host {
  if (account === undefined) return host;
  const routes = accountRoutes().filter(({ procedure }) => account.servedProcedures.has(procedure));
  if (routes.length === 0) return host;
  const paths = new Set(routes.map(({ path }) => path));
  return {
    projectId: host.projectId,
    served: new Set([...host.served, ...routes.map(({ procedure }) => procedure)]),
    fetch: (request, mcpClient, writer, creator) =>
      paths.has(new URL(request.url).pathname)
        ? account.fetch(request)
        : host.fetch(request, mcpClient, writer, creator),
  };
}
