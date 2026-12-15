import { COLLAB_UPGRADE_ROUTES } from '../collaboration-host.ts';
import { BRAIN_MCP_PATH } from '../mcp/brain/shared/contract.ts';
import { HEALTH_PROBE_PATH } from './http-app.ts';

const MCP_OAUTH_METADATA_PATH = '/.well-known/oauth-protected-resource';

export const PROTOCOL_PATHS: readonly string[] = [
  HEALTH_PROBE_PATH,
  ...COLLAB_UPGRADE_ROUTES,
  MCP_OAUTH_METADATA_PATH,
  BRAIN_MCP_PATH,
];
