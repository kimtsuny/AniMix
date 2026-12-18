import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";

export type TraceStatus = "success" | "error";

export type TraceMetadata = Record<string, unknown>;

export interface TraceRequestMetadata {
  animeId?: number | string | null;
  seasonNumber?: number | string | null;
  offset?: number | string | null;
  limit?: number | string | null;
  mode?: "guest" | "authenticated" | string;
  httpStatus?: number;
  [key: string]: unknown;
}

export interface TraceSpan {
  id: string;
  parentSpanId: string | null;
  name: string;
  startOffsetMs: number;
  endOffsetMs: number;
  durationMs: number;
  status: TraceStatus;
  error?: string;
  metadata?: TraceMetadata;
}

export interface TraceEvent {
  name: string;
  offsetMs: number;
  spanId: string | null;
  metadata?: TraceMetadata;
}

export interface PerformanceTraceReport {
  type: "performance_trace";
  traceId: string;
  timestamp: string;
  request: TraceRequestMetadata;
  totalDurationMs: number;
  status: TraceStatus;
  spans: TraceSpan[];
  counters: Record<string, number>;
  events: TraceEvent[];
}

export interface TraceSpanHandle {
  addMetadata(extra: TraceMetadata): void;
}

export interface TraceContext {
  readonly traceId: string;
  readonly startTime: number;
  readonly timestamp: string;
  request: TraceRequestMetadata;
  spans: TraceSpan[];
  counters: Record<string, number>;
  events: TraceEvent[];
  status: TraceStatus;
  finished: boolean;
  nextSpanSeq: number;
  openSpanIds: Set<string>;
  droppedSpans: number;
  droppedEvents: number;
  onReport?: (report: PerformanceTraceReport) => void;
}

export interface WithTraceOptions {
  onReport?: (report: PerformanceTraceReport) => void;
}

interface TraceStore {
  trace: TraceContext;
  currentSpanId: string | null;
}

const MAX_SPANS_PER_TRACE = 2000;
const MAX_EVENTS_PER_TRACE = 2000;
const MAX_ERROR_LENGTH = 300;

const traceStorage = new AsyncLocalStorage<TraceStore>();

function roundMs(ms: number): number {
  return Math.round(ms * 100) / 100;
}

function formatTraceError(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  return msg.length > MAX_ERROR_LENGTH
    ? `${msg.slice(0, MAX_ERROR_LENGTH - 3)}...`
    : msg;
}

const NOOP_SPAN_HANDLE: TraceSpanHandle = {
  addMetadata: () => {},
};

/**
 * Executes a callback within an isolated, request-scoped AsyncLocalStorage trace context.
 * Automatically finalizes the trace report in a finally block if not already finalized.
 */
export async function withTrace<T>(
  metadata: TraceRequestMetadata,
  callback: () => Promise<T> | T,
  options?: WithTraceOptions
): Promise<T> {
  const trace: TraceContext = {
    traceId: randomUUID(),
    startTime: performance.now(),
    timestamp: new Date().toISOString(),
    request: { ...metadata },
    spans: [],
    counters: {},
    events: [],
    status: "success",
    finished: false,
    nextSpanSeq: 1,
    openSpanIds: new Set<string>(),
    droppedSpans: 0,
    droppedEvents: 0,
    onReport: options?.onReport,
  };

  return traceStorage.run({ trace, currentSpanId: null }, async () => {
    try {
      return await callback();
    } catch (err) {
      trace.status = "error";
      throw err;
    } finally {
      if (!trace.finished) {
        finishTrace(trace.status);
      }
    }
  });
}

/**
 * Returns the active request trace context, or undefined when running outside a trace.
 */
export function getTraceContext(): TraceContext | undefined {
  return traceStorage.getStore()?.trace;
}

/**
 * Merges additional request metadata fields into the active trace context.
 */
export function updateTraceRequest(extra: TraceRequestMetadata): void {
  const store = traceStorage.getStore();
  if (!store || store.trace.finished) return;
  Object.assign(store.trace.request, extra);
}

function startSpanRecord(
  store: TraceStore,
  name: string,
  metadata?: TraceMetadata
): {
  spanId: string;
  spanStart: number;
  spanRecord: TraceSpan;
  tracked: boolean;
  handle: TraceSpanHandle;
} {
  const { trace, currentSpanId } = store;
  const spanId = `s${trace.nextSpanSeq++}`;
  const spanStart = performance.now();
  const startOffsetMs = roundMs(spanStart - trace.startTime);

  const spanRecord: TraceSpan = {
    id: spanId,
    parentSpanId: currentSpanId,
    name,
    startOffsetMs,
    endOffsetMs: startOffsetMs,
    durationMs: 0,
    status: "success",
    ...(metadata && Object.keys(metadata).length > 0
      ? { metadata: { ...metadata } }
      : {}),
  };

  let tracked = false;
  if (trace.spans.length < MAX_SPANS_PER_TRACE) {
    trace.spans.push(spanRecord);
    trace.openSpanIds.add(spanId);
    tracked = true;
  } else {
    trace.droppedSpans++;
  }

  const handle: TraceSpanHandle = {
    addMetadata(extra: TraceMetadata) {
      if (!tracked || trace.finished) return;
      if (!spanRecord.metadata) {
        spanRecord.metadata = { ...extra };
      } else {
        Object.assign(spanRecord.metadata, extra);
      }
    },
  };

  return { spanId, spanStart, spanRecord, tracked, handle };
}

function finishSpanRecord(
  trace: TraceContext,
  spanId: string,
  spanStart: number,
  spanRecord: TraceSpan,
  tracked: boolean
): void {
  if (!tracked || trace.finished) return;
  trace.openSpanIds.delete(spanId);
  const spanEnd = performance.now();
  spanRecord.endOffsetMs = roundMs(spanEnd - trace.startTime);
  spanRecord.durationMs = roundMs(spanEnd - spanStart);
}

/**
 * Measures an async (or sync) operation as a child span of the currently active span.
 * When called outside an active trace context, executes the callback directly with no overhead.
 */
export async function traceStep<T>(
  name: string,
  callback: (span: TraceSpanHandle) => Promise<T> | T,
  metadata?: TraceMetadata
): Promise<T> {
  const store = traceStorage.getStore();
  if (!store || store.trace.finished) {
    return await callback(NOOP_SPAN_HANDLE);
  }

  const { trace } = store;
  const { spanId, spanStart, spanRecord, tracked, handle } = startSpanRecord(
    store,
    name,
    metadata
  );

  return traceStorage.run({ trace, currentSpanId: spanId }, async () => {
    try {
      return await callback(handle);
    } catch (err) {
      spanRecord.status = "error";
      spanRecord.error = formatTraceError(err);
      throw err;
    } finally {
      finishSpanRecord(trace, spanId, spanStart, spanRecord, tracked);
    }
  });
}

/**
 * Measures a synchronous operation as a child span without introducing an extra microtask tick.
 * When called outside an active trace context, executes the callback directly.
 */
export function traceStepSync<T>(
  name: string,
  callback: (span: TraceSpanHandle) => T,
  metadata?: TraceMetadata
): T {
  const store = traceStorage.getStore();
  if (!store || store.trace.finished) {
    return callback(NOOP_SPAN_HANDLE);
  }

  const { trace } = store;
  const { spanId, spanStart, spanRecord, tracked, handle } = startSpanRecord(
    store,
    name,
    metadata
  );

  return traceStorage.run({ trace, currentSpanId: spanId }, () => {
    try {
      return callback(handle);
    } catch (err) {
      spanRecord.status = "error";
      spanRecord.error = formatTraceError(err);
      throw err;
    } finally {
      finishSpanRecord(trace, spanId, spanStart, spanRecord, tracked);
    }
  });
}

/**
 * Records a point-in-time event within the active trace context.
 */
export function traceEvent(name: string, metadata?: TraceMetadata): void {
  const store = traceStorage.getStore();
  if (!store || store.trace.finished) return;

  const { trace, currentSpanId } = store;
  if (trace.events.length >= MAX_EVENTS_PER_TRACE) {
    trace.droppedEvents++;
    return;
  }

  trace.events.push({
    name,
    offsetMs: roundMs(performance.now() - trace.startTime),
    spanId: currentSpanId,
    ...(metadata && Object.keys(metadata).length > 0
      ? { metadata: { ...metadata } }
      : {}),
  });
}

/**
 * Increments a named counter in the active trace context.
 */
export function traceIncrement(name: string, amount = 1): void {
  const store = traceStorage.getStore();
  if (!store || store.trace.finished) return;
  if (!Number.isFinite(amount)) return;

  store.trace.counters[name] = (store.trace.counters[name] ?? 0) + amount;
}

/**
 * Finalizes the active trace, emits one structured JSON log line, and clears
 * request-scoped collections to prevent memory retention. Idempotent.
 */
export function finishTrace(
  status?: TraceStatus
): PerformanceTraceReport | null {
  const store = traceStorage.getStore();
  if (!store) return null;

  const { trace } = store;
  if (trace.finished) return null;

  trace.finished = true;
  const endTime = performance.now();
  const totalDurationMs = roundMs(endTime - trace.startTime);
  const finalStatus = status ?? trace.status;
  trace.status = finalStatus;

  const counters: Record<string, number> = {
    anikotoSearchRequests: 0,
    animeParadiseSearchRequests: 0,
    aniListRequests: 0,
    candidatesFound: 0,
    providerEpisodeFetches: 0,
    ...trace.counters,
  };

  if (trace.droppedSpans > 0) {
    counters.droppedSpans = trace.droppedSpans;
  }
  if (trace.droppedEvents > 0) {
    counters.droppedEvents = trace.droppedEvents;
  }

  const spans = trace.spans.map((span) => {
    if (trace.openSpanIds.has(span.id)) {
      return {
        ...span,
        endOffsetMs: totalDurationMs,
        durationMs: roundMs(totalDurationMs - span.startOffsetMs),
        status: "error" as TraceStatus,
        error: span.error ?? "unfinished_at_trace_end",
      };
    }
    return span;
  });

  const report: PerformanceTraceReport = {
    type: "performance_trace",
    traceId: trace.traceId,
    timestamp: trace.timestamp,
    request: { ...trace.request },
    totalDurationMs,
    status: finalStatus,
    spans,
    counters,
    events: [...trace.events],
  };

  const onReport = trace.onReport;

  // Release request-scoped references immediately
  trace.spans.length = 0;
  trace.events.length = 0;
  trace.openSpanIds.clear();
  trace.counters = {};
  trace.request = {};
  trace.onReport = undefined;

  if (onReport) {
    onReport(report);
  } else {
    console.log(JSON.stringify(report));
  }

  return report;
}
