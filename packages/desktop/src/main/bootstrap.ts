import type { AppState, SchemaIncompatibilityDiagnostic } from './state-store.ts';

type SchemaCompatibilityResult =
  | { status: 'ok' }
  | { status: 'incompatible'; diagnostic: SchemaIncompatibilityDiagnostic };

interface BootstrapDeps {
  loadAppState: () => AppState;
  evaluateSchemaCompatibility: (
    state: AppState,
    maxSupported: number,
    currentBuild: string,
  ) => SchemaCompatibilityResult;
  publishAppState: (state: AppState) => void;
  registerIpcHandlers: () => void | Promise<void>;
  startPersonalSettings: () => void;
  refreshApplicationMenu: () => void;
  installDockIcon: () => void;
  log: { warn: (msg: string, obj?: unknown) => void };
  appVersion: string;
  maxSupportedSchemaVersion: number;
}

interface BootstrapResult {
  pendingSchemaIncompatibility: SchemaIncompatibilityDiagnostic | null;
}

export async function runBootstrap(deps: BootstrapDeps): Promise<BootstrapResult> {
  const appState = deps.loadAppState();

  let pendingSchemaIncompatibility: SchemaIncompatibilityDiagnostic | null = null;
  const compat = deps.evaluateSchemaCompatibility(
    appState,
    deps.maxSupportedSchemaVersion,
    deps.appVersion,
  );
  if (compat.status === 'incompatible') {
    pendingSchemaIncompatibility = compat.diagnostic;
    deps.log.warn('[main] schemaVersion incompatibility detected', compat.diagnostic);
  }

  deps.publishAppState(appState);
  await deps.registerIpcHandlers();

  deps.startPersonalSettings();

  deps.refreshApplicationMenu();
  deps.installDockIcon();

  return { pendingSchemaIncompatibility };
}
