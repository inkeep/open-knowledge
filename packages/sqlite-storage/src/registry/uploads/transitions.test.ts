import { describe, expect, test } from 'vitest';
import { UPLOAD_RECORD_END_CAUSES } from '../../db/schema.ts';
import {
  decideUploadEvent,
  UPLOAD_EVENT_KINDS,
  UPLOAD_TRANSITIONS,
  type UploadEventKind,
  uploadEffects,
} from './transitions.ts';

describe('the upload state machine', () => {
  test('follows the spec transitions out of uploading', () => {
    expect(decideUploadEvent('uploading', 'complete')).toEqual({ kind: 'move', to: 'complete' });
    expect(decideUploadEvent('uploading', 'door-refused')).toEqual({
      kind: 'move',
      to: 'discarded',
      reason: 'discarded',
      cause: 'door-refused',
    });
    expect(decideUploadEvent('uploading', 'replace-target-gone')).toEqual({
      kind: 'move',
      to: 'discarded',
      reason: 'discarded',
      cause: 'replace-target-gone',
    });
    expect(decideUploadEvent('uploading', 'folder-sync-release')).toEqual({
      kind: 'move',
      to: 'discarded',
      reason: 'discarded',
      cause: 'folder-sync-release',
    });
    expect(decideUploadEvent('uploading', 'content-mismatch')).toEqual({
      kind: 'move',
      to: 'unfinished',
      reason: 'failed',
    });
    expect(decideUploadEvent('uploading', 'digest-mismatch')).toEqual({
      kind: 'move',
      to: 'discarded',
      reason: 'discarded',
      cause: 'digest-mismatch',
    });
    expect(decideUploadEvent('uploading', 'expire')).toEqual({
      kind: 'move',
      to: 'unfinished',
      reason: 'expired',
    });
    expect(decideUploadEvent('uploading', 'agent-hold-expire')).toEqual({
      kind: 'move',
      to: 'discarded',
      reason: 'discarded',
      cause: 'agent-hold-expired',
    });
    expect(decideUploadEvent('uploading', 'abandon')).toEqual({
      kind: 'move',
      to: 'unfinished',
      reason: 'abandoned',
    });
    expect(decideUploadEvent('uploading', 'discard')).toEqual({
      kind: 'move',
      to: 'discarded',
      reason: 'discarded',
      cause: 'uploader-discard',
    });
    expect(decideUploadEvent('uploading', 'folder-delete')).toEqual({
      kind: 'move',
      to: 'discarded',
      reason: 'discarded',
      cause: 'folder-delete',
    });
  });

  test('locks an uploading file against member delete but lets any member remove a didn’t-finish entry', () => {
    expect(decideUploadEvent('uploading', 'member-delete')).toEqual({
      kind: 'refuse',
      refusal: 'uploading',
    });
    expect(decideUploadEvent('unfinished', 'member-delete')).toEqual({
      kind: 'move',
      to: 'discarded',
      reason: 'discarded',
      cause: 'member-delete',
    });
  });

  test('a door refusal, a vanished replace target, a folder sync release and a lost skill scope move exactly as an uploader discard does, each recording its own cause', () => {
    const rows: string[] = [];
    for (const event of [
      'discard',
      'door-refused',
      'replace-target-gone',
      'folder-sync-release',
      'skill-scope-lost',
    ] as const)
      for (const state of ['uploading', 'unfinished', 'complete', 'discarded'] as const) {
        const step = decideUploadEvent(state, event);
        rows.push(
          `${event}:${state} ${step.kind === 'move' ? `->${step.to} cause=${step.cause ?? 'none'}` : step.kind === 'refuse' ? `refuse ${step.refusal}` : 'stay'}`,
        );
      }
    expect(rows).toEqual([
      'discard:uploading ->discarded cause=uploader-discard',
      'discard:unfinished ->discarded cause=uploader-discard',
      'discard:complete refuse complete',
      'discard:discarded stay',
      'door-refused:uploading ->discarded cause=door-refused',
      'door-refused:unfinished ->discarded cause=door-refused',
      'door-refused:complete refuse complete',
      'door-refused:discarded stay',
      'replace-target-gone:uploading ->discarded cause=replace-target-gone',
      'replace-target-gone:unfinished ->discarded cause=replace-target-gone',
      'replace-target-gone:complete refuse complete',
      'replace-target-gone:discarded stay',
      'folder-sync-release:uploading ->discarded cause=folder-sync-release',
      'folder-sync-release:unfinished ->discarded cause=folder-sync-release',
      'folder-sync-release:complete refuse complete',
      'folder-sync-release:discarded stay',
      'skill-scope-lost:uploading ->discarded cause=skill-scope-lost',
      'skill-scope-lost:unfinished ->discarded cause=skill-scope-lost',
      'skill-scope-lost:complete refuse complete',
      'skill-scope-lost:discarded stay',
    ]);
  });

  test('a create for the exact name takes a didn’t-finish entry back to uploading', () => {
    expect(decideUploadEvent('unfinished', 'takeover')).toEqual({ kind: 'move', to: 'uploading' });
    expect(decideUploadEvent('uploading', 'takeover')).toEqual({
      kind: 'refuse',
      refusal: 'uploading',
    });
  });

  test('ended and complete uploads refuse more parts, and repeated endings are no-ops', () => {
    expect(decideUploadEvent('unfinished', 'part')).toEqual({ kind: 'refuse', refusal: 'ended' });
    expect(decideUploadEvent('discarded', 'complete')).toEqual({
      kind: 'refuse',
      refusal: 'ended',
    });
    expect(decideUploadEvent('complete', 'part')).toEqual({ kind: 'refuse', refusal: 'complete' });
    expect(decideUploadEvent('complete', 'complete')).toEqual({ kind: 'stay' });
    expect(decideUploadEvent('complete', 'discard')).toEqual({
      kind: 'refuse',
      refusal: 'complete',
    });
    expect(decideUploadEvent('unfinished', 'abandon')).toEqual({ kind: 'stay' });
    expect(decideUploadEvent('discarded', 'discard')).toEqual({ kind: 'stay' });
    expect(decideUploadEvent('complete', 'agent-hold-expire')).toEqual({ kind: 'stay' });
    expect(decideUploadEvent('unfinished', 'agent-hold-expire')).toEqual({ kind: 'stay' });
  });

  test('every move releases or commits exactly once, and only an uploading upload aborts parts', () => {
    const moves: string[] = [];
    for (const [event, row] of Object.entries(UPLOAD_TRANSITIONS)) {
      for (const [from, step] of Object.entries(row)) {
        if (step.kind !== 'move') continue;
        const effects = uploadEffects(from as keyof typeof row, step);
        moves.push(
          `${event}:${from}->${step.to} abort=${effects.abortParts} release=${effects.release} reserve=${effects.reserve} commit=${effects.commit} listing=${effects.listing}`,
        );
      }
    }
    expect(moves.sort()).toEqual([
      'abandon:uploading->unfinished abort=true release=true reserve=false commit=false listing=entry-changed',
      'agent-hold-expire:uploading->discarded abort=true release=true reserve=false commit=false listing=entry-removed',
      'complete:uploading->complete abort=false release=false reserve=false commit=true listing=entry-completed',
      'content-mismatch:uploading->unfinished abort=true release=true reserve=false commit=false listing=entry-changed',
      'digest-mismatch:uploading->discarded abort=true release=true reserve=false commit=false listing=entry-removed',
      'discard:unfinished->discarded abort=false release=false reserve=false commit=false listing=entry-removed',
      'discard:uploading->discarded abort=true release=true reserve=false commit=false listing=entry-removed',
      'door-refused:unfinished->discarded abort=false release=false reserve=false commit=false listing=entry-removed',
      'door-refused:uploading->discarded abort=true release=true reserve=false commit=false listing=entry-removed',
      'expire:uploading->unfinished abort=true release=true reserve=false commit=false listing=entry-changed',
      'folder-delete:unfinished->discarded abort=false release=false reserve=false commit=false listing=entry-removed',
      'folder-delete:uploading->discarded abort=true release=true reserve=false commit=false listing=entry-removed',
      'folder-sync-release:unfinished->discarded abort=false release=false reserve=false commit=false listing=entry-removed',
      'folder-sync-release:uploading->discarded abort=true release=true reserve=false commit=false listing=entry-removed',
      'member-delete:unfinished->discarded abort=false release=false reserve=false commit=false listing=entry-removed',
      'page-import:uploading->discarded abort=true release=true reserve=false commit=false listing=entry-removed',
      'replace-target-gone:unfinished->discarded abort=false release=false reserve=false commit=false listing=entry-removed',
      'replace-target-gone:uploading->discarded abort=true release=true reserve=false commit=false listing=entry-removed',
      'skill-scope-lost:unfinished->discarded abort=false release=false reserve=false commit=false listing=entry-removed',
      'skill-scope-lost:uploading->discarded abort=true release=true reserve=false commit=false listing=entry-removed',
      'takeover:unfinished->uploading abort=false release=false reserve=true commit=false listing=entry-changed',
    ]);
  });

  test('a discard records who ended it, and no other ending carries a cause', () => {
    const causes: string[] = [];
    for (const [event, row] of Object.entries(UPLOAD_TRANSITIONS))
      for (const [from, step] of Object.entries(row))
        if (step.kind === 'move')
          causes.push(`${event}:${from}->${step.to} cause=${step.cause ?? 'none'}`);
    expect(causes.sort()).toEqual([
      'abandon:uploading->unfinished cause=none',
      'agent-hold-expire:uploading->discarded cause=agent-hold-expired',
      'complete:uploading->complete cause=none',
      'content-mismatch:uploading->unfinished cause=none',
      'digest-mismatch:uploading->discarded cause=digest-mismatch',
      'discard:unfinished->discarded cause=uploader-discard',
      'discard:uploading->discarded cause=uploader-discard',
      'door-refused:unfinished->discarded cause=door-refused',
      'door-refused:uploading->discarded cause=door-refused',
      'expire:uploading->unfinished cause=none',
      'folder-delete:unfinished->discarded cause=folder-delete',
      'folder-delete:uploading->discarded cause=folder-delete',
      'folder-sync-release:unfinished->discarded cause=folder-sync-release',
      'folder-sync-release:uploading->discarded cause=folder-sync-release',
      'member-delete:unfinished->discarded cause=member-delete',
      'page-import:uploading->discarded cause=page-import',
      'replace-target-gone:unfinished->discarded cause=replace-target-gone',
      'replace-target-gone:uploading->discarded cause=replace-target-gone',
      'skill-scope-lost:unfinished->discarded cause=skill-scope-lost',
      'skill-scope-lost:uploading->discarded cause=skill-scope-lost',
      'takeover:unfinished->uploading cause=none',
    ]);
  });

  test('every recorded end cause is one a discard in the table records, and telemetry can list them all', () => {
    const recorded = new Set<string>();
    for (const row of Object.values(UPLOAD_TRANSITIONS))
      for (const step of Object.values(row))
        if (step.kind === 'move' && step.cause !== undefined) recorded.add(step.cause);
    expect([...recorded].sort()).toEqual([...UPLOAD_RECORD_END_CAUSES].sort());
    expect([...UPLOAD_RECORD_END_CAUSES].sort()).toEqual([
      'agent-hold-expired',
      'digest-mismatch',
      'door-refused',
      'folder-delete',
      'folder-sync-release',
      'member-delete',
      'page-import',
      'replace-target-gone',
      'skill-scope-lost',
      'uploader-discard',
    ]);
  });

  test('has a decision for every event in every state', () => {
    const events: UploadEventKind[] = [...UPLOAD_EVENT_KINDS];
    expect(Object.keys(UPLOAD_TRANSITIONS).sort()).toEqual([...events].sort());
    expect([...events].sort()).toEqual([
      'abandon',
      'agent-hold-expire',
      'complete',
      'content-mismatch',
      'digest-mismatch',
      'discard',
      'door-refused',
      'expire',
      'folder-delete',
      'folder-sync-release',
      'member-delete',
      'page-import',
      'part',
      'replace-target-gone',
      'skill-scope-lost',
      'takeover',
    ]);
    for (const event of events)
      expect(Object.keys(UPLOAD_TRANSITIONS[event]).sort()).toEqual([
        'complete',
        'discarded',
        'unfinished',
        'uploading',
      ]);
  });
});
