import type { SkillScope } from '../../schemas/api/tags-search.ts';
import type { SkillBundle } from '../adapters/shared.ts';

export type PluginProviderId = string;

export interface PluginProviderHome {
  readonly harness: string;
  readonly dir: string;
}

export interface PluginSourceInspection {
  readonly provider: PluginProviderId;
  readonly plugin: string;
  readonly version: string | null;
  readonly marketplace: string | null;
  readonly repositoryUrl: string | null;
}

export interface PluginCapabilities {
  readonly commands: boolean;
  readonly hooks: boolean;
  readonly mcp: boolean;
  readonly agents: boolean;
}

export interface PluginBundleInspection {
  readonly provider: PluginProviderId;
  readonly plugin: string;
  readonly version: string | null;
  readonly description: string | null;
  readonly repositoryUrl: string | null;
  readonly bundledSkills: readonly string[];
  readonly capabilities: PluginCapabilities;
  readonly setupSupported: boolean;
}

export interface PluginProviderAdapter {
  readonly id: PluginProviderId;
  homes(home: string): readonly PluginProviderHome[];
  enumerate(home: string, harness: string, projectDir?: string, scope?: SkillScope): SkillBundle[];
  inspectSource(source: string): {
    readonly plugin: string;
    readonly version?: string;
    readonly marketplace?: string;
  } | null;
  repositoryUrl(source: string): string | null;
  resolveUpdateSource(source: string): string;
  detectDir(dir: string): {
    readonly plugin: string;
    readonly version?: string;
    readonly description?: string;
    readonly setupSupported: boolean;
  } | null;
}
