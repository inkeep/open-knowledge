import type { StartBrainServerProgress } from '../background-host/control/brain-server.ts';
import type { LocalEndpointValue } from '../background-host/control/local-endpoint.ts';
import type { ImportProgress } from './local-brains.ts';
import type { LocalEndpointRead, LocalEndpointSource } from './shell-window.ts';

type Interchangeable<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
type Expect<T extends true> = T;

type PageStartProgress = Omit<StartBrainServerProgress, 'projectId'>;
const _progressIsTheStartFrame: Expect<Interchangeable<ImportProgress, PageStartProgress>> = true;
void _progressIsTheStartFrame;

type FrameWithAnotherPhase = Omit<ImportProgress, 'phase'> & {
  readonly phase: ImportProgress['phase'] | 'idle';
};

// @ts-expect-error -- a frame with a phase the start operation never sends is told apart from the start's own frame.
const _anotherPhase: Expect<Interchangeable<FrameWithAnotherPhase, PageStartProgress>> = true;
void _anotherPhase;

declare const endpointAsMainReadsIt: LocalEndpointValue;

const _readWithTheFingerprint: LocalEndpointRead = {
  state: 'available',
  // @ts-expect-error -- the endpoint main reads carries the certificate's fingerprint, which a page never receives.
  endpoint: endpointAsMainReadsIt,
};
void _readWithTheFingerprint;

const _sourceWithTheFingerprint: LocalEndpointSource = {
  // @ts-expect-error -- a page's source can never hand out the certificate's fingerprint.
  current: () => ({ state: 'available', endpoint: endpointAsMainReadsIt }),
  subscribe: () => () => {},
};
void _sourceWithTheFingerprint;

const _readWithoutTheFingerprint: LocalEndpointRead = {
  state: 'available',
  endpoint: {
    origin: endpointAsMainReadsIt.origin,
    capability: endpointAsMainReadsIt.capability,
    offersStartAtLogin: endpointAsMainReadsIt.offersStartAtLogin,
  },
};
void _readWithoutTheFingerprint;
