// The orchestrator operations the client calls, keyed by the `operationId` of cello's OpenAPI
// files. src/client/contract.test.ts checks every entry against the pinned copies of those files.

export interface Operation {
  /** The `operationId` of the OpenAPI file. */
  id: string;
  method: 'GET' | 'POST';
  /** The path template, with `{name}` for each path parameter. */
  path: string;
  /** The `op` of the error messages. */
  label: string;
}

export const OPERATIONS = {
  listPipelines: {
    id: 'listPipelines',
    method: 'GET',
    path: '/v1/pipelines',
    label: 'client: list pipelines',
  },
  getPipeline: {
    id: 'getPipeline',
    method: 'GET',
    path: '/v1/pipelines/{namespace}/{name}',
    label: 'client: get pipeline',
  },
  triggerRun: {
    id: 'triggerRun',
    method: 'POST',
    path: '/v1/pipelines/{namespace}/{name}/runs',
    label: 'client: trigger run',
  },
  listQueues: { id: 'listQueues', method: 'GET', path: '/v1/queues', label: 'client: list queues' },
  listRuns: { id: 'listRuns', method: 'GET', path: '/v1/runs', label: 'client: list runs' },
  getRun: { id: 'getRun', method: 'GET', path: '/v1/runs/{runId}', label: 'client: get run' },
  listRunEvents: {
    id: 'listRunEvents',
    method: 'GET',
    path: '/v1/runs/{runId}/events',
    label: 'client: list run events',
  },
  listRunTasks: {
    id: 'listRunTasks',
    method: 'GET',
    path: '/v1/runs/{runId}/tasks',
    label: 'client: list run tasks',
  },
  cancelRun: {
    id: 'cancelRun',
    method: 'POST',
    path: '/v1/runs/{runId}/cancel',
    label: 'client: cancel run',
  },
  retryRun: {
    id: 'retryRun',
    method: 'POST',
    path: '/v1/runs/{runId}/retry',
    label: 'client: retry run',
  },
  listAuditRecords: {
    id: 'listAuditRecords',
    method: 'GET',
    path: '/v1/audit',
    label: 'client: list audit records',
  },
  enqueueTask: {
    id: 'enqueueTask',
    method: 'POST',
    path: '/v1/tasks',
    label: 'client: enqueue task',
  },
  getTask: { id: 'getTask', method: 'GET', path: '/v1/tasks/{taskId}', label: 'client: get task' },
  listWorkers: {
    id: 'listWorkers',
    method: 'GET',
    path: '/v1/workers',
    label: 'client: list workers',
  },
} as const satisfies Record<string, Operation>;

/** Fills the `{name}` segments of the path, escaping each so that a value cannot address another route. */
export function operationPath(operation: Operation, params: Record<string, string> = {}): string {
  return operation.path.replace(/\{(\w+)\}/g, (_match, name: string) => {
    const value = params[name];
    if (value === undefined) throw new Error(`${operation.label}: missing path parameter ${name}`);
    return encodeURIComponent(value);
  });
}
