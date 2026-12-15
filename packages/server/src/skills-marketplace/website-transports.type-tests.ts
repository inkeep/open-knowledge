import type { BrainRuntimeOptions } from '../brain-runtime.ts';
import type { BrainMcpOptions } from '../mcp/brain/handler.ts';
import type { BrainMcpServeOptions } from '../mcp/brain/server.ts';
import type { BrainSkillsPublicApiOptions } from '../public-api/skills.ts';
import type { SkillFetchTransports } from './acquire.ts';

// @ts-expect-error Registry fetch alone cannot select website admission
const bareFetch: SkillFetchTransports = globalThis.fetch;
// @ts-expect-error Website admission must be explicitly selected
const registryOnly: SkillFetchTransports = { registry: globalThis.fetch };
// @ts-expect-error Runtime roots must select website admission
const runtime: Pick<BrainRuntimeOptions, 'websiteTransport'> = {};
// @ts-expect-error MCP roots must select website admission
const mcp: Pick<BrainMcpOptions, 'websiteTransport'> = {};
// @ts-expect-error MCP serving roots must select website admission
const serving: Pick<BrainMcpServeOptions, 'websiteTransport'> = {};
// @ts-expect-error Public API roots must select website admission
const publicApi: Pick<BrainSkillsPublicApiOptions, 'websiteTransport'> = {};
void bareFetch;
void registryOnly;
void runtime;
void mcp;
void serving;
void publicApi;
