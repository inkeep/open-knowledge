const NO_BRAIN_RUNTIME =
  'A window with no brain runtime is a Desktop window that shows no brain, or a browser tab before its server answers or after it answers the brain bootstrap operation with 404 or 501.';

export const RUNTIME_PROFILE_CAPABILITY_ALLOWLIST = {
  'packages/app/src/hooks/use-skills.ts':
    'Readiness gate: keys the skills cache on whether the brain runtime has resolved, on whether the window has one and on whether it reaches Global skills, so the list refetches when the server answers.',
  'packages/app/src/lib/acp/agent-host.ts': `Host kind: Desktop runs the in-app agents itself for a Cloud window with a brain runtime, which depends on the window, not on what the server serves (servers advertise agentThreads). ${NO_BRAIN_RUNTIME}`,
  'packages/app/src/lib/brain-api-fetch.ts': `Plumbing: a window with no brain runtime sends /api requests as they are, and one with a brain runtime routes them to /v1, which is a host-kind decision, not a capability. ${NO_BRAIN_RUNTIME}`,
};
