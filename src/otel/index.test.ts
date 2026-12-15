import { SpanKind, SpanStatusCode, context, trace } from '@opentelemetry/api';
import {
  InMemorySpanExporter,
  type ReadableSpan,
  SimpleSpanProcessor,
  StackContextManager,
  TracerProvider,
} from '@opentelemetry/sdk-trace';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { silentLogger } from '../logger.js';
import type { TaskContext } from '../worker/define.js';
import type { Task } from '../worker/task.js';
import { otelInterceptor } from './index.js';

const traceId = '0af7651916cd43dd8448eb211c80319c';
const spanId = 'b7ad6b7169203331';

const task = (extra: Partial<Task> = {}): Task => ({
  id: '00000000-0000-4000-8000-000000000001',
  name: 'extract',
  attempt: 2,
  maxAttempts: 3,
  priority: 0,
  input: null,
  workerId: '00000000-0000-4000-8000-000000000002',
  ...extra,
});

const contextFor = (t: Task): TaskContext => ({
  task: t,
  signal: new AbortController().signal,
  logger: silentLogger,
});

let exporter: InMemorySpanExporter;
let provider: TracerProvider;

beforeEach(() => {
  exporter = new InMemorySpanExporter();
  provider = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] });
});
afterEach(() => {
  context.disable();
});

const parentSpanId = (span: ReadableSpan): string | undefined => span.parentSpanContext?.spanId;

async function run(
  t: Task,
  next: (ctx: TaskContext) => Promise<unknown> = () => Promise.resolve('ok'),
): Promise<ReadableSpan> {
  await otelInterceptor({ tracerProvider: provider })(contextFor(t), next);
  const [span] = exporter.getFinishedSpans();
  if (span === undefined) throw new Error('no span was exported');
  return span;
}

describe('otelInterceptor', () => {
  it('starts a consumer span as a child of the delivery span', async () => {
    const span = await run(
      task({
        traceparent: `00-${traceId}-${spanId}-01`,
        tracestate: 'vendor=value',
        runId: 'run-1',
        pipeline: 'ingest',
        stage: 'extract',
      }),
    );
    expect(span.name).toBe('handle extract');
    expect(span.kind).toBe(SpanKind.CONSUMER);
    expect(span.spanContext().traceId).toBe(traceId);
    expect(parentSpanId(span)).toBe(spanId);
    expect(span.spanContext().traceFlags).toBe(1);
    expect(span.spanContext().traceState?.serialize()).toBe('vendor=value');
    expect(span.instrumentationScope.name).toBe('@cellodotdev/cello-sdk/otel');
    expect(span.attributes).toEqual({
      'cello.task.id': '00000000-0000-4000-8000-000000000001',
      'cello.task.name': 'extract',
      'cello.task.attempt': 2,
      'cello.worker.id': '00000000-0000-4000-8000-000000000002',
      'cello.run.id': 'run-1',
      'cello.pipeline': 'ingest',
      'cello.stage': 'extract',
    });
  });

  it('leaves out the run attributes of a task queued directly and starts a new trace without a traceparent', async () => {
    const span = await run(task());
    expect(parentSpanId(span)).toBeUndefined();
    expect(span.spanContext().traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(span.spanContext().traceId).not.toBe(traceId);
    expect(Object.keys(span.attributes)).toEqual([
      'cello.task.id',
      'cello.task.name',
      'cello.task.attempt',
      'cello.worker.id',
    ]);
  });

  it.each([
    ['an unsupported version', `ff-${traceId}-${spanId}-01`],
    ['an all-zero trace id', `00-${'0'.repeat(32)}-${spanId}-01`],
    ['an all-zero span id', `00-${traceId}-${'0'.repeat(16)}-01`],
    ['upper-case hex', `00-${traceId.toUpperCase()}-${spanId}-01`],
    ['a short trace id', `00-${traceId.slice(1)}-${spanId}-01`],
    ['garbage', 'not a traceparent'],
  ])('starts a new trace for %s', async (_name, traceparent) => {
    const span = await run(task({ traceparent }));
    expect(parentSpanId(span)).toBeUndefined();
    expect(span.spanContext().traceId).not.toBe(traceId);
  });

  it('continues the unsampled decision of the delivery span, so nothing is exported', async () => {
    context.setGlobalContextManager(new StackContextManager());
    let flags: number | undefined;
    await otelInterceptor({ tracerProvider: provider })(
      contextFor(task({ traceparent: `00-${traceId}-${spanId}-00` })),
      () => {
        flags = trace.getActiveSpan()?.spanContext().traceFlags;
        return Promise.resolve(null);
      },
    );
    expect(flags).toBe(0);
    expect(exporter.getFinishedSpans()).toEqual([]);
  });

  it('runs the handler inside the span', async () => {
    context.setGlobalContextManager(new StackContextManager());
    let active: string | undefined;
    const span = await run(task({ traceparent: `00-${traceId}-${spanId}-01` }), (ctx) => {
      active = trace.getActiveSpan()?.spanContext().spanId;
      return Promise.resolve(ctx.task.name);
    });
    expect(active).toBe(span.spanContext().spanId);
  });

  it('returns the handler result and records an error on the span', async () => {
    const interceptor = otelInterceptor({ tracerProvider: provider });
    expect(await interceptor(contextFor(task()), () => Promise.resolve(42))).toBe(42);

    const failure = new Error('boom');
    await expect(interceptor(contextFor(task()), () => Promise.reject(failure))).rejects.toBe(
      failure,
    );
    const [, failed] = exporter.getFinishedSpans();
    expect(failed?.status).toEqual({ code: SpanStatusCode.ERROR, message: 'boom' });
    expect(failed?.events[0]).toMatchObject({ name: 'exception' });
    expect(failed?.events[0]?.attributes?.['exception.message']).toBe('boom');
  });

  it('ends the span when the handler throws something that is not an Error', async () => {
    const thrower = (): Promise<unknown> => {
      // eslint-disable-next-line @typescript-eslint/only-throw-error
      throw 'plain';
    };
    await expect(
      otelInterceptor({ tracerProvider: provider })(contextFor(task()), thrower),
    ).rejects.toBe('plain');
    expect(exporter.getFinishedSpans()[0]?.status).toEqual({
      code: SpanStatusCode.ERROR,
      message: 'plain',
    });
  });

  it('uses the global tracer provider by default', async () => {
    trace.setGlobalTracerProvider(provider);
    try {
      await otelInterceptor()(contextFor(task()), () => Promise.resolve(1));
      expect(exporter.getFinishedSpans()).toHaveLength(1);
    } finally {
      trace.disable();
    }
  });
});
