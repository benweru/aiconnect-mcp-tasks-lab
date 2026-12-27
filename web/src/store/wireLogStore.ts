import { useSyncExternalStore } from 'react';
import type { FaultMode, ProtocolVersion } from '../../../worker/src/types.ts';

export interface SseFrameNote {
  timestamp: string;
  label: string;
}

export interface WireEvent {
  id: number;
  timestamp: string;
  protocol: ProtocolVersion;
  faultMode: FaultMode;
  method: string;
  toolName: string | null;
  httpStatus: number | null;
  latencyMs: number | null;
  injectedFault: string | null;
  idempotencyKey: string | null;
  taskId: string | null;
  taskStatus: string | null;
  executedCount: number | null;
  replayed: boolean;
  isRetry: boolean;
  isStream: boolean;
  streamClosed: boolean;
  errorText: string | null;
  sseFrames: SseFrameNote[];
}

export interface WireLogState {
  events: WireEvent[];
  retryCount: number;
  faultCount: number;
  activeTaskId: string | null;
  finalTaskStatus: string;
  executedCount: number | null;
  replayed: boolean;
  lastIdempotencyKey: string | null;
}

export interface WireEventToken {
  id: number;
  generation: number;
}

const INITIAL_STATE: WireLogState = {
  events: [],
  retryCount: 0,
  faultCount: 0,
  activeTaskId: null,
  finalTaskStatus: 'idle',
  executedCount: null,
  replayed: false,
  lastIdempotencyKey: null,
};

function nowLabel(): string {
  return new Date().toISOString().slice(11, 23);
}

export class WireLogStore {
  private state: WireLogState = { ...INITIAL_STATE, events: [] };
  // Monotonic event IDs + generation counter ensure late SSE frames after clear()
  // can never collide with or overwrite newer timeline entries.
  private nextId = 1;
  private generation = 1;
  private readonly seenMethodPerTask = new Set<string>();
  private readonly listeners = new Set<() => void>();

  getSnapshot = (): WireLogState => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  private emit() {
    for (const listener of this.listeners) {
      listener();
    }
  }

  clear() {
    this.generation += 1;
    this.seenMethodPerTask.clear();
    this.state = { ...INITIAL_STATE, events: [] };
    this.emit();
  }

  beginEvent(input: {
    protocol: ProtocolVersion;
    faultMode: FaultMode;
    method: string;
    toolName: string | null;
    taskId: string | null;
    idempotencyKey: string | null;
  }): WireEventToken {
    const id = this.nextId++;
    const generation = this.generation;
    let isRetry = false;
    if (
      input.taskId &&
      (input.method === 'tasks/result' ||
        input.method === 'subscriptions/listen' ||
        input.method === 'tasks/get')
    ) {
      const key = `${input.taskId}:${input.method}`;
      if (this.seenMethodPerTask.has(key)) {
        isRetry = true;
      } else {
        this.seenMethodPerTask.add(key);
      }
    }

    const entry: WireEvent = {
      id,
      timestamp: nowLabel(),
      protocol: input.protocol,
      faultMode: input.faultMode,
      method: input.method,
      toolName: input.toolName,
      httpStatus: null,
      latencyMs: null,
      injectedFault: null,
      idempotencyKey: input.idempotencyKey,
      taskId: input.taskId,
      taskStatus: null,
      executedCount: null,
      replayed: false,
      isRetry,
      isStream: false,
      streamClosed: false,
      errorText: null,
      sseFrames: [],
    };

    this.state = {
      ...this.state,
      events: [...this.state.events, entry],
      retryCount: this.state.retryCount + (isRetry ? 1 : 0),
      activeTaskId: input.taskId ?? this.state.activeTaskId,
      lastIdempotencyKey: input.idempotencyKey ?? this.state.lastIdempotencyKey,
    };
    this.emit();
    return { id, generation };
  }

  updateEvent(
    token: WireEventToken,
    patch: Partial<Omit<WireEvent, 'id' | 'sseFrames'>>,
  ) {
    if (token.generation !== this.generation) {
      return;
    }
    let found = false;
    let faultIncrement = 0;
    const events = this.state.events.map((ev) => {
      if (ev.id !== token.id) return ev;
      found = true;
      if (patch.injectedFault && !ev.injectedFault) {
        faultIncrement = 1;
      }
      return { ...ev, ...patch };
    });

    if (!found) return;

    this.state = {
      ...this.state,
      events,
      faultCount: this.state.faultCount + faultIncrement,
      activeTaskId: patch.taskId ?? this.state.activeTaskId,
      finalTaskStatus: patch.taskStatus ?? this.state.finalTaskStatus,
      executedCount:
        patch.executedCount !== undefined && patch.executedCount !== null
          ? patch.executedCount
          : this.state.executedCount,
      replayed: patch.replayed !== undefined ? patch.replayed : this.state.replayed,
      lastIdempotencyKey: patch.idempotencyKey ?? this.state.lastIdempotencyKey,
    };
    this.emit();
  }

  appendSseFrame(
    token: WireEventToken,
    label: string,
    summaryPatch?: {
      taskStatus?: string;
      executedCount?: number;
      replayed?: boolean;
      streamClosed?: boolean;
    },
  ) {
    if (token.generation !== this.generation) {
      return;
    }
    let found = false;
    const frame: SseFrameNote = { timestamp: nowLabel(), label };
    const events = this.state.events.map((ev) => {
      if (ev.id !== token.id) return ev;
      found = true;
      return {
        ...ev,
        taskStatus: summaryPatch?.taskStatus ?? ev.taskStatus,
        executedCount: summaryPatch?.executedCount ?? ev.executedCount,
        replayed: summaryPatch?.replayed ?? ev.replayed,
        streamClosed: summaryPatch?.streamClosed ?? ev.streamClosed,
        sseFrames: [...ev.sseFrames, frame],
      };
    });

    if (!found) return;

    this.state = {
      ...this.state,
      events,
      finalTaskStatus: summaryPatch?.taskStatus ?? this.state.finalTaskStatus,
      executedCount: summaryPatch?.executedCount ?? this.state.executedCount,
      replayed: summaryPatch?.replayed ?? this.state.replayed,
    };
    this.emit();
  }

  setFinalStatus(status: string) {
    this.state = {
      ...this.state,
      finalTaskStatus: status,
    };
    this.emit();
  }
}

export const wireLogStore = new WireLogStore();

export function useWireLog(): WireLogState {
  return useSyncExternalStore(wireLogStore.subscribe, wireLogStore.getSnapshot);
}
