/// <reference types="vite/client" />
/// <reference types="vite-plugin-svgr/client" />

interface ImportMetaEnv {
  readonly VITE_TELEMETRY_DEBUG?: string;
  readonly VITE_POSTHOG_PROJECT_TOKEN?: string;
  readonly VITE_POSTHOG_HOST?: string;
  readonly VITE_SENTRY_DSN?: string;
  readonly VITE_SENTRY_ENVIRONMENT?: 'local' | 'staging' | 'production';
  readonly VITE_SENTRY_RELEASE?: string;
  readonly VITE_SENTRY_TRACES_SAMPLE_RATE?: string;
  /**
   * PROD-build override for `installColdMountInstrumentation()`. Set to the
   * literal string `'1'` to install the prototype monkey-patches and per-
   * component instrumentation in PROD builds; any other value (including
   * unset) leaves the existing PROD short-circuit intact. Matches Vite's
   * env-var serialization (string, not boolean). Lives under the default
   * `VITE_` envPrefix alongside the other `VITE_OK_PERF_*` rollout flags so
   * no custom prefix entry is needed in `vite.config.ts`.
   */
  readonly VITE_OK_PERF_INSTRUMENT?: string;
}

declare module 'lucide-react/dist/esm/icons/bot' {
  export const __iconNode: [string, Record<string, string>][];
}

declare module 'lucide-react/dist/esm/icons/cloud-off' {
  export const __iconNode: [string, Record<string, string>][];
}

declare module 'lucide-react/dist/esm/icons/link-2' {
  export const __iconNode: [string, Record<string, string>][];
}

declare module 'lucide-react/dist/esm/icons/link-2-off' {
  export const __iconNode: [string, Record<string, string>][];
}

declare module 'lucide-react/dist/esm/icons/lock' {
  export const __iconNode: [string, Record<string, string>][];
}

declare module 'lucide-react/dist/esm/icons/package' {
  export const __iconNode: [string, Record<string, string>][];
}

declare module 'lucide-react/dist/esm/icons/pin' {
  export const __iconNode: [string, Record<string, string>][];
}

declare module 'lucide-react/dist/esm/icons/users' {
  export const __iconNode: [string, Record<string, string>][];
}

declare namespace globalThis {
  var __graphHarness:
    | {
        clickDoc: (documentPath: string) => boolean;
        clickBackground: () => boolean;
        clickExternal: (url: string) => boolean;
        getNodeVisualState: (
          documentPath: string,
        ) => import('@/components/graph-view-utils').GraphNodeVisualState | null;
        getNodeClickPoint: (nodeKey: string) => {
          x: number;
          y: number;
        } | null;
        getLayoutMetrics: () => {
          graphHeight: number;
          containerHeight: number;
          availableHeight: number;
        };
        getLinkClickPoint: (
          sourceDocumentPath: string,
          targetPath: string,
        ) => { x: number; y: number } | null;
        isSimulationSettled: () => boolean;
      }
    | undefined;
  /**
   * DEV-only: injects synthetic ACP thread frames at the socket boundary so a
   * browser test can drive the real client, fold, and transcript renderer
   * without an agent process. Tree-shaken from production bundles by the
   * `import.meta.env.DEV` guard in `AgentThreadClientBinder.tsx`.
   */
  var __acpThreadHarness: import('@/lib/acp/dev-thread-harness').AcpThreadHarness | undefined;
  var __providerPool: import('@/editor/provider-pool').ProviderPool | undefined;
  var __activeProvider: import('@hocuspocus/provider').HocuspocusProvider | null;
  /**
   * DEV-only: TipTap `Editor` instance of the currently-active pooled doc.
   * Playwright reads `editor.state.selection` to close the PM-selection-sync
   * race. Tree-shaken from production
   * bundles by the `import.meta.env.DEV` guard in `DocumentContext.tsx`.
   */
  var __activeEditor: import('@tiptap/core').Editor | null;
  /**
   * Test-only hook: force-reject the cached syncPromise for a docName.
   * Returns true if an entry was rejected, false otherwise.
   */
  var __test_rejectSyncPromise:
    | ((documentPath: string, kind?: 'timeout' | 'disconnect') => boolean)
    | undefined;
  /**
   * Test-only hook: arm a rejection to fire on the NEXT syncPromise creation
   * for `docName`. Race-free alternative to `__test_rejectSyncPromise` for
   * localhost where the real sync completes in <10ms and a post-hoc polling
   * loop cannot reliably observe the pending entry before it resolves.
   * See sync-promise.ts for timing rationale.
   */
  var __test_armPendingRejection:
    | ((documentPath: string, kind?: 'timeout' | 'predisconnect') => void)
    | undefined;
  /**
   * Test-only hook: close the active HocuspocusProvider's WebSocket to exercise
   * post-sync reconnect paths.
   */
  var __test_closeActiveWebSocket: (() => boolean) | undefined;
  var __test_pageListCache:
    | {
        invalidate: () => boolean;
        beginRefresh: () => number;
        isNull: () => boolean;
        republish: () => boolean;
      }
    | undefined;
}

declare module '*?layout-asset' {
  export const url: string;
  export const integrity: string;
}
