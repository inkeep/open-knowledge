import { describe, expect, test } from 'vitest';
import type { ConvertExportSummary } from '../../../shared/convert-host-protocol.ts';
import {
  CONVERT_RUNNING_STAGES,
  type ConvertAttemptEvent,
  type ConvertAttemptState,
  type ConvertCloudHold,
  type ConvertHolds,
  type ConvertLocalHold,
  type ConvertOutcome,
  type ConvertRunningStage,
  convertOutcome,
  convertStage,
  convertStopAllowed,
  convertStopRequested,
  describeConvertAttempt,
  inheritedLocalHold,
  isConvertAttemptActive,
  keptHandoff,
  startConvertAttempt,
  transitionConvertAttempt,
} from './attempt-state.ts';

const OUTCOME: ConvertOutcome = { problem: 'network', message: 'offline', planLimit: null };
const OPEN_FAILED: ConvertOutcome = {
  problem: 'cloud-open-failed',
  message: 'window did not open',
  planLimit: null,
};
const EXPORTED: ConvertExportSummary = {
  manifestFile: '/tmp/out/manifest.json',
  batchFiles: [],
  attachments: [],
  localOnlyAttachments: [],
  keptAttachments: [],
  seedFile: null,
  seedDocuments: 0,
  settings: {},
};

const LOCAL_HOLDS = ['serving', 'stopped', 'moving', 'moved'] as const satisfies ConvertLocalHold[];
const CLOUD_HOLDS = [
  'none',
  'importing',
  'sealing',
  'sealed',
] as const satisfies ConvertCloudHold[];

function running(
  stage: ConvertRunningStage,
  local: ConvertLocalHold,
  cloud: ConvertCloudHold,
  stop: 'none' | 'requested' = 'none',
): ConvertAttemptState {
  return { kind: 'running', stage, stop, holds: { local, cloud } };
}

function cleaningUp(
  stage: ConvertRunningStage,
  ending: 'stopped' | ConvertOutcome,
  holds: ConvertHolds,
): ConvertAttemptState {
  return {
    kind: 'cleaning-up',
    stage,
    ending: ending === 'stopped' ? { kind: 'stopped' } : { kind: 'failed', outcome: ending },
    holds,
  };
}

function needsAttention(
  outcome: ConvertOutcome,
  local: ConvertLocalHold,
  kept: boolean,
): ConvertAttemptState {
  return {
    kind: 'needs-attention',
    outcome,
    handoff: kept ? { kind: 'kept', exported: EXPORTED } : { kind: 'none' },
    holds: { local, cloud: 'sealed' },
  };
}

const READY: ConvertAttemptState = { kind: 'ready', holds: { local: 'moved', cloud: 'sealed' } };
const STOPPED: ConvertAttemptState = {
  kind: 'stopped',
  holds: { local: 'stopped', cloud: 'none' },
};
const FAILED: ConvertAttemptState = {
  kind: 'failed',
  outcome: OUTCOME,
  holds: { local: 'stopped', cloud: 'none' },
};

const STATES = {
  creating: running('creating', 'serving', 'none'),
  uploadingImport: running('uploading', 'moving', 'importing'),
  uploadingImportStopRequested: running('uploading', 'moving', 'importing', 'requested'),
  checkingSealing: running('checking', 'moving', 'sealing'),
  checkingSealed: running('checking', 'moving', 'sealed'),
  connectingSealed: running('connecting', 'moving', 'sealed'),
  connectingMoved: running('connecting', 'moved', 'sealed'),
  cleaningFailed: cleaningUp('uploading', OUTCOME, { local: 'moving', cloud: 'importing' }),
  cleaningStopped: cleaningUp('creating', 'stopped', { local: 'serving', cloud: 'none' }),
  ready: READY,
  stopped: STOPPED,
  failed: FAILED,
  handoffKept: needsAttention(OPEN_FAILED, 'moved', true),
  attentionMoving: needsAttention(OUTCOME, 'moving', false),
} satisfies Record<string, ConvertAttemptState>;

type StateName = keyof typeof STATES;

const PHASE_EVENTS = {
  stop: { kind: 'stop-requested' },
  moved: { kind: 'local-moved' },
  handedOff: { kind: 'handed-off' },
  wrong: { kind: 'went-wrong', outcome: OUTCOME, stopped: false, handoff: null },
  stoppedSignal: { kind: 'went-wrong', outcome: OUTCOME, stopped: true, handoff: null },
  openFailed: { kind: 'went-wrong', outcome: OPEN_FAILED, stopped: false, handoff: EXPORTED },
  cleanedUp: { kind: 'cleaned-up' },
  resumed: { kind: 'resumed' },
  released: { kind: 'handoff-released' },
} satisfies Record<string, ConvertAttemptEvent>;

type EventName = keyof typeof PHASE_EVENTS;

const PHASE_MOVES: readonly (readonly [StateName, EventName, ConvertAttemptState])[] = [
  ['creating', 'stop', running('creating', 'serving', 'none', 'requested')],
  ['uploadingImport', 'stop', STATES.uploadingImportStopRequested],
  ['connectingSealed', 'moved', STATES.connectingMoved],
  ['checkingSealed', 'moved', running('checking', 'moved', 'sealed')],
  ['connectingMoved', 'handedOff', READY],
  ['creating', 'wrong', cleaningUp('creating', OUTCOME, { local: 'serving', cloud: 'none' })],
  ['uploadingImport', 'wrong', STATES.cleaningFailed],
  [
    'uploadingImportStopRequested',
    'wrong',
    cleaningUp('uploading', 'stopped', { local: 'moving', cloud: 'importing' }),
  ],
  [
    'checkingSealing',
    'wrong',
    cleaningUp('checking', OUTCOME, { local: 'moving', cloud: 'sealing' }),
  ],
  ['checkingSealed', 'wrong', STATES.attentionMoving],
  ['connectingSealed', 'wrong', STATES.attentionMoving],
  ['connectingMoved', 'wrong', needsAttention(OUTCOME, 'moved', false)],
  ['creating', 'stoppedSignal', STATES.cleaningStopped],
  [
    'uploadingImport',
    'stoppedSignal',
    cleaningUp('uploading', 'stopped', { local: 'moving', cloud: 'importing' }),
  ],
  [
    'uploadingImportStopRequested',
    'stoppedSignal',
    cleaningUp('uploading', 'stopped', { local: 'moving', cloud: 'importing' }),
  ],
  [
    'checkingSealing',
    'stoppedSignal',
    cleaningUp('checking', 'stopped', { local: 'moving', cloud: 'sealing' }),
  ],
  ['checkingSealed', 'stoppedSignal', STATES.attentionMoving],
  ['connectingSealed', 'stoppedSignal', STATES.attentionMoving],
  ['connectingMoved', 'stoppedSignal', needsAttention(OUTCOME, 'moved', false)],
  [
    'creating',
    'openFailed',
    cleaningUp('creating', OPEN_FAILED, { local: 'serving', cloud: 'none' }),
  ],
  [
    'uploadingImport',
    'openFailed',
    cleaningUp('uploading', OPEN_FAILED, { local: 'moving', cloud: 'importing' }),
  ],
  [
    'uploadingImportStopRequested',
    'openFailed',
    cleaningUp('uploading', 'stopped', { local: 'moving', cloud: 'importing' }),
  ],
  [
    'checkingSealing',
    'openFailed',
    cleaningUp('checking', OPEN_FAILED, { local: 'moving', cloud: 'sealing' }),
  ],
  ['checkingSealed', 'openFailed', needsAttention(OPEN_FAILED, 'moving', false)],
  ['connectingSealed', 'openFailed', needsAttention(OPEN_FAILED, 'moving', false)],
  ['connectingMoved', 'openFailed', STATES.handoffKept],
  [
    'cleaningFailed',
    'cleanedUp',
    { kind: 'failed', outcome: OUTCOME, holds: { local: 'moving', cloud: 'importing' } },
  ],
  ['cleaningStopped', 'cleanedUp', { kind: 'stopped', holds: { local: 'serving', cloud: 'none' } }],
  ['handoffKept', 'resumed', STATES.connectingMoved],
  ['handoffKept', 'released', needsAttention(OPEN_FAILED, 'moved', false)],
];

function expectedPhaseMove(state: StateName, event: EventName): ConvertAttemptState | null {
  return PHASE_MOVES.find(([from, on]) => from === state && on === event)?.[2] ?? null;
}

const PAIRS = (Object.keys(STATES) as StateName[]).flatMap((state) =>
  (Object.keys(PHASE_EVENTS) as EventName[]).map((event) => [state, event] as const),
);

describe('the conversion attempt machine', () => {
  test.each(PAIRS)('%s on %s', (state, event) => {
    const from = STATES[state];
    const to = transitionConvertAttempt(from, PHASE_EVENTS[event]);
    const expected = expectedPhaseMove(state, event);
    if (expected === null) expect(to).toBe(from);
    else expect(to).toEqual(expected);
  });

  test('a running attempt only moves forward through the stages', () => {
    for (const from of CONVERT_RUNNING_STAGES)
      for (const to of CONVERT_RUNNING_STAGES) {
        const state = running(from, 'serving', 'none');
        const next = transitionConvertAttempt(state, { kind: 'stage-reached', stage: to });
        if (CONVERT_RUNNING_STAGES.indexOf(to) > CONVERT_RUNNING_STAGES.indexOf(from))
          expect(next).toEqual(running(to, 'serving', 'none'));
        else expect(next).toBe(state);
      }
  });

  test('only a running attempt reaches a stage', () => {
    for (const name of Object.keys(STATES) as StateName[]) {
      const state = STATES[name];
      if (state.kind === 'running') continue;
      expect(transitionConvertAttempt(state, { kind: 'stage-reached', stage: 'connecting' })).toBe(
        state,
      );
    }
  });

  const HOLD_MOVES = [
    ['local-stopped', 'local', 'serving', 'stopped'],
    ['local-marked-moving', 'local', 'stopped', 'moving'],
    ['local-restored', 'local', 'moving', 'stopped'],
    ['import-begun', 'cloud', 'none', 'importing'],
    ['seal-started', 'cloud', 'importing', 'sealing'],
    ['seal-refused', 'cloud', 'sealing', 'importing'],
    ['sealed', 'cloud', 'sealing', 'sealed'],
    ['import-aborted', 'cloud', 'importing', 'none'],
  ] as const;

  test.each(HOLD_MOVES)(
    '%s moves the %s hold from %s to %s while the attempt runs or cleans up, and nowhere else',
    (kind, side, from, to) => {
      const values: readonly string[] = side === 'local' ? LOCAL_HOLDS : CLOUD_HOLDS;
      for (const value of values) {
        const holds = {
          local: side === 'local' ? (value as ConvertLocalHold) : 'moving',
          cloud: side === 'cloud' ? (value as ConvertCloudHold) : 'none',
        } satisfies ConvertHolds;
        const active: readonly ConvertAttemptState[] = [
          running('uploading', holds.local, holds.cloud),
          cleaningUp('uploading', OUTCOME, holds),
        ];
        for (const state of active) {
          const next = transitionConvertAttempt(state, { kind });
          if (value === from) expect(next).toEqual({ ...state, holds: { ...holds, [side]: to } });
          else expect(next).toBe(state);
        }
      }
      for (const state of [READY, STOPPED, FAILED, STATES.handoffKept, STATES.attentionMoving])
        expect(transitionConvertAttempt(state, { kind })).toBe(state);
    },
  );

  test('the local brain is marked moved only after the cloud brain is sealed', () => {
    for (const cloud of CLOUD_HOLDS) {
      const state = running('connecting', 'moving', cloud);
      const next = transitionConvertAttempt(state, { kind: 'local-moved' });
      if (cloud === 'sealed') expect(next).toEqual(running('connecting', 'moved', 'sealed'));
      else expect(next).toBe(state);
    }
  });
});

describe('what the attempt shows and allows', () => {
  test('Stop is offered while running until the cloud brain starts sealing', () => {
    for (const cloud of CLOUD_HOLDS) {
      const allowed = cloud === 'none' || cloud === 'importing';
      expect(convertStopAllowed(running('uploading', 'moving', cloud))).toBe(allowed);
      expect(convertStopAllowed(running('uploading', 'moving', cloud, 'requested'))).toBe(allowed);
    }
    for (const name of Object.keys(STATES) as StateName[]) {
      const state = STATES[name];
      if (state.kind !== 'running') expect(convertStopAllowed(state)).toBe(false);
    }
  });

  test('cleaning up keeps showing the stage it failed at, without Stop', () => {
    const state = STATES.cleaningFailed;
    expect(convertStage(state)).toBe('uploading');
    expect(isConvertAttemptActive(state)).toBe(true);
    expect(convertStopAllowed(state)).toBe(false);
    expect(convertOutcome(state)).toBeNull();
    expect(describeConvertAttempt(state)).toBe('cleaning-up:uploading');
  });

  test('a settled attempt shows its kind as its stage, and only a failure carries an outcome', () => {
    expect(
      [READY, STOPPED, FAILED, STATES.handoffKept].map((state) => [
        convertStage(state),
        isConvertAttemptActive(state),
        convertOutcome(state),
        describeConvertAttempt(state),
      ]),
    ).toEqual([
      ['ready', false, null, 'ready'],
      ['stopped', false, null, 'stopped'],
      ['failed', false, OUTCOME, 'failed'],
      ['needs-attention', false, OPEN_FAILED, 'needs-attention'],
    ]);
  });

  test('only a kept handoff can be resumed', () => {
    expect(keptHandoff(STATES.handoffKept)).toBe(EXPORTED);
    expect(keptHandoff(STATES.attentionMoving)).toBeNull();
    expect(keptHandoff(READY)).toBeNull();
  });

  test('a stop request is visible only while the attempt runs', () => {
    expect(convertStopRequested(STATES.uploadingImportStopRequested)).toBe(true);
    expect(convertStopRequested(STATES.uploadingImport)).toBe(false);
    expect(convertStopRequested(STATES.cleaningStopped)).toBe(false);
  });

  test('a new attempt starts preparing and inherits a local brain an earlier attempt left stopped', () => {
    expect(inheritedLocalHold(null)).toBe('serving');
    expect(
      LOCAL_HOLDS.map((local) =>
        inheritedLocalHold({ kind: 'stopped', holds: { local, cloud: 'none' } }),
      ),
    ).toEqual(['serving', 'stopped', 'stopped', 'serving']);
    expect(startConvertAttempt('stopped')).toEqual(running('preparing', 'stopped', 'none'));
  });
});
