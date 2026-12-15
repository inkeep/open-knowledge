import { type ReactElement, type ReactNode, useSyncExternalStore } from 'react';
import type { ProseMessage } from '@/lib/named-message';
import { registerBrainScopeReset } from './brain-scope';
import { createHostCount } from './host-count';

export interface LeaveChoice {
  readonly label: string | ReactElement;
  readonly run: () => void;
}

export interface LeaveRequest {
  readonly id: string;
  readonly title: ProseMessage;
  readonly description: ReactNode;
  readonly stay: LeaveChoice;
  readonly actions: readonly (LeaveChoice & { readonly label: string; readonly kind?: 'retry' })[];
  readonly leave: LeaveChoice & { readonly destructive: boolean };
}

export type LeaveRequestDraft = Omit<LeaveRequest, 'id' | 'actions'> & {
  readonly actions?: LeaveRequest['actions'];
};

let requests: readonly LeaveRequest[] = [];
const listeners = new Set<() => void>();
// precedent #project-scope-as-one-unit app-wide: counts mounted sync dots that show leave requests, which unmount with their project.
const leaveHosts = createHostCount<null>();

function notify(): void {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function withdraw(id: string): boolean {
  if (!requests.some((request) => request.id === id)) return false;
  requests = requests.filter((request) => request.id !== id);
  notify();
  return true;
}

export function askToLeave(draft: LeaveRequestDraft): () => void {
  const id = crypto.randomUUID();
  const once =
    (choice: LeaveChoice): LeaveChoice['run'] =>
    () => {
      if (withdraw(id)) choice.run();
    };
  requests = [
    ...requests,
    {
      id,
      title: draft.title,
      description: draft.description,
      stay: { label: draft.stay.label, run: once(draft.stay) },
      actions: (draft.actions ?? []).map((action) => ({
        ...action,
        run: once(action),
      })),
      leave: {
        label: draft.leave.label,
        destructive: draft.leave.destructive,
        run: once(draft.leave),
      },
    },
  ];
  notify();
  return () => {
    withdraw(id);
  };
}

export function currentLeaveRequests(): readonly LeaveRequest[] {
  return requests;
}

export function useLeaveRequests(): readonly LeaveRequest[] {
  return useSyncExternalStore(subscribe, currentLeaveRequests, currentLeaveRequests);
}

export function hostLeaveRequests(): () => void {
  return leaveHosts.host(null);
}

function readHosted(): boolean {
  return leaveHosts.hosted(null);
}

export function useLeaveRequestsHosted(): boolean {
  return useSyncExternalStore(leaveHosts.subscribe, readHosted, readHosted);
}

export function resetLeaveRequestsForTests(): void {
  if (requests.length === 0) return;
  requests = [];
  notify();
}

export function stayOnEveryLeaveRequest(): void {
  for (let pending = requests.at(0); pending !== undefined; pending = requests.at(0)) {
    pending.stay.run();
    withdraw(pending.id);
  }
}

registerBrainScopeReset(stayOnEveryLeaveRequest);
