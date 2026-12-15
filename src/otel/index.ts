// OpenTelemetry tracing for a worker. This entry point is the only place that imports
// @opentelemetry/api, an optional peer dependency (docs/adr/0003-optional-integrations.md).
import {
  type Context,
  ROOT_CONTEXT,
  SpanKind,
  SpanStatusCode,
  type TracerProvider,
  context,
  createTraceState,
  isValidSpanId,
  isValidTraceId,
  trace,
} from '@opentelemetry/api';
import type { Interceptor } from '../worker/options.js';
import type { Task } from '../worker/task.js';

/** Options of {@link otelInterceptor}. */
export interface OtelInterceptorOptions {
  /** Default: the global tracer provider. */
  tracerProvider?: TracerProvider;
}

const tracerName = '@cellodotdev/cello-sdk/otel';
const traceparentPattern = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/;

/**
 * The context of the delivery's span: the remote parent named by the task's `traceparent` and
 * `tracestate`, or the root context (a new trace) when the task has none or it is malformed.
 */
function parentContext(task: Task): Context {
  const match = traceparentPattern.exec(task.traceparent ?? '');
  if (match === null) return ROOT_CONTEXT;
  const [, version, traceId, spanId, flags] = match;
  if (version === 'ff' || !isValidTraceId(traceId ?? '') || !isValidSpanId(spanId ?? '')) {
    return ROOT_CONTEXT;
  }
  return trace.setSpanContext(ROOT_CONTEXT, {
    traceId: traceId as string,
    spanId: spanId as string,
    traceFlags: Number.parseInt(flags as string, 16) & 1,
    isRemote: true,
    ...(task.tracestate ? { traceState: createTraceState(task.tracestate) } : {}),
  });
}

/**
 * An interceptor that starts a consumer span `handle <task name>` for every task, as a child of
 * the delivery's span (the task's `traceparent`), runs the handler inside it and records a thrown
 * error on it. A redelivery appears as a sibling in the run's trace.
 *
 * @example
 * ```ts
 * const worker = new Worker({ interceptors: [otelInterceptor()] });
 * ```
 */
export function otelInterceptor(options: OtelInterceptorOptions = {}): Interceptor {
  const tracer = (options.tracerProvider ?? trace.getTracerProvider()).getTracer(tracerName);
  return async (ctx, next) => {
    const { task } = ctx;
    const parent = parentContext(task);
    const span = tracer.startSpan(
      `handle ${task.name}`,
      {
        kind: SpanKind.CONSUMER,
        attributes: {
          'cello.task.id': task.id,
          'cello.task.name': task.name,
          'cello.task.attempt': task.attempt,
          'cello.worker.id': task.workerId,
          ...(task.runId === undefined
            ? {}
            : {
                'cello.run.id': task.runId,
                'cello.pipeline': task.pipeline ?? '',
                'cello.stage': task.stage ?? '',
              }),
        },
      },
      parent,
    );
    try {
      return await context.with(trace.setSpan(parent, span), () => next(ctx));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      span.recordException(error instanceof Error ? error : message);
      span.setStatus({ code: SpanStatusCode.ERROR, message });
      throw error;
    } finally {
      span.end();
    }
  };
}
