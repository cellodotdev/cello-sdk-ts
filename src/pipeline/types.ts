// The types mirror the Pipeline custom resource (cello.dev/v1alpha1) field for field, so that a
// pipeline declared in code is the manifest the orchestrator reconciles (docs/adr/0004-pipeline-manifests.md).
// An optional field that is left out is left out of the manifest.

import type {
  EnvFromSource,
  EnvVar,
  LocalObjectReference,
  PodSecurityContext,
  ResourceRequirements,
  SecurityContext,
  Toleration,
} from './core-v1.js';

/**
 * A duration in Go's `time.ParseDuration` syntax, such as `30s`, `5m` or `1h30m`. At least one
 * second and at most 32 characters. It is written to the manifest as given.
 */
export type Duration = string;

/** What happens when a scheduled run is due while an earlier run is still running. */
export type ConcurrencyPolicy = 'Forbid' | 'Allow';

/**
 * How a stage splits the previous stage's output arrays into tasks. `PerAvailableWorker` is
 * deprecated (cello ADR-0005): the batch count depends on which workers are registered when the
 * stage is queued. Use `PerItem` with `maxParallel`.
 */
export type FanOut = 'PerItem' | 'PerAvailableWorker';

/** What a failed task means for the run. `Continue` needs a stage with `fanOut`. */
export type FailurePolicy = 'FailFast' | 'Continue';

/** How the delay between attempts grows: `Fixed` waits `initial` every time, `Exponential` doubles it up to `max`. */
export type BackoffType = 'Fixed' | 'Exponential';

/** One durable multi-stage pipeline definition. */
export interface Pipeline {
  /** `metadata.name`: a DNS-1123 subdomain. */
  name: string;
  /** `metadata.namespace`. Absent leaves the namespace to the applier. */
  namespace?: string;
  /** Copied to `metadata.labels`; keys are written sorted. */
  labels?: Record<string, string>;
  /** Copied to `metadata.annotations`; keys are written sorted. */
  annotations?: Record<string, string>;
  /** A five-field cron expression evaluated in UTC. Absent: the scheduler never starts a run. */
  schedule?: string;
  /** Stops schedule ticks and the trigger endpoint from starting runs. Runs in progress continue. */
  suspend?: boolean;
  /** Keeps only the newest finished runs of an outcome. Absent keeps runs for the orchestrator-wide retention age. */
  historyLimit?: HistoryLimit;
  /** Absent: the CRD default, `Forbid`. */
  concurrencyPolicy?: ConcurrencyPolicy;
  /** Limits a run, measured from its start. Absent: no limit. */
  runTimeout?: Duration;
  /** Run in order; each completes durably before the next starts. */
  stages: Stage[];
}

/** One step of a pipeline, run by the workers registered for its name. */
export interface Stage {
  /** Identifies the stage within the pipeline; also the task name its workers register under. */
  name: string;
  /** The container image that runs the stage. */
  image: string;
  /** Overrides the image entrypoint. */
  command?: string[];
  /** Splits the previous stage's output arrays into tasks. The first stage cannot fan out. */
  fanOut?: FanOut;
  /** The number of items in each task of a `PerItem` stage, 1 to 10000. Absent: the CRD default, 1. */
  batchSize?: number;
  /** How many tasks of the stage are assigned at once, across runs. Absent: no limit. */
  maxParallel?: number;
  /** Delivers a failed task again. Absent: the first failure is final. */
  retry?: Retry;
  /** Absent: the CRD default, `FailFast`. */
  failurePolicy?: FailurePolicy;
  /** The share of the stage's tasks, 0 to 100, that may fail with `Continue` before the run fails. Absent: the CRD default, 100. */
  maxFailedPercent?: number;
  /** Limits how fast the stage's tasks are claimed and lets workers pause the stage. */
  rateLimit?: RateLimit;
  /** Limits one delivery of a task, measured from the claim. Absent: no limit. */
  timeout?: Duration;
  /**
   * How many workers serve the stage and how many tasks each runs at once.
   */
  worker?: StageWorker;
}

/**
 * How the orchestrator runs a stage's worker pods: `Deployment` keeps a pool whose size follows
 * the queue; `Job` starts one pod per queued task, for workers that handle one task and exit.
 */
export type WorkerMode = 'Deployment' | 'Job';

/** The range of worker replicas that serve a stage. */
export interface WorkerReplicas {
  min: number;
  max: number;
}

/** The worker pods the orchestrator runs for a stage. */
export interface StageWorker {
  /** Absent: the CRD default, `Deployment`. `Job` needs the stage's `maxParallel`, a `capacity` of 1 and a worker that registers with the `single-task` lifecycle. */
  mode?: WorkerMode;
  /** Bounds the replicas of the stage's Deployment. Required with mode `Deployment`, not allowed with mode `Job`. */
  replicas?: WorkerReplicas;
  /** The number of tasks one worker runs at once, 1 to 1024; it must be 1 with mode `Job`. Absent: the worker's own default. */
  capacity?: number;
  /** Environment variables of the worker container; the orchestrator's own `CELLO_*` variables win, so names that start with `CELLO_` are rejected. */
  env?: EnvVar[];
  /** The sources of the worker container's environment variables. */
  envFrom?: EnvFromSource[];
  /** The worker container's resource requests and limits. */
  resources?: ResourceRequirements;
  /** The service account the worker pods run as. */
  serviceAccountName?: string;
  /** The secrets the kubelet uses to pull the stage image. */
  imagePullSecrets?: LocalObjectReference[];
  /** Restricts the nodes the worker pods may run on. */
  nodeSelector?: Record<string, string>;
  /** Lets the worker pods run on tainted nodes. */
  tolerations?: Toleration[];
  /** How long a stopping worker pod may drain before it is killed; 0 or more. */
  terminationGracePeriodSeconds?: number;
  /** Labels of the worker pods; the orchestrator's own labels win. */
  podLabels?: Record<string, string>;
  /** Annotations of the worker pods. */
  podAnnotations?: Record<string, string>;
  /**
   * Replaces the pod security context the orchestrator sets by default (non-root as uid and gid
   * 65532, the runtime's default seccomp profile); it is not merged with it. Set it for an image
   * that needs another user.
   */
  podSecurityContext?: PodSecurityContext;
  /**
   * Replaces the container security context the orchestrator sets by default (no privilege
   * escalation, a read-only root filesystem, all capabilities dropped); it is not merged with it.
   * Set it for an image that writes outside /tmp.
   */
  securityContext?: SecurityContext;
}

/** How often a failed task of a stage is delivered again. */
export interface Retry {
  /** The counted deliveries a task may use, 1 to 100. */
  maxAttempts: number;
  /** Delays the retries. Absent: a task is retried at once. */
  backoff?: Backoff;
}

/** The delay between attempts of a failed task. */
export interface Backoff {
  type: BackoffType;
  /** The delay before the second attempt. Required. */
  initial: Duration;
  /** Caps an `Exponential` delay; only `Exponential` may set it and it must be at least `initial`. */
  max?: Duration;
}

/** Limits the claims of a stage's tasks and lets workers pause the stage. `max` and `period` are set together; a rate limit sets them, `pause`, or both. */
export interface RateLimit {
  /** The number of claims allowed in any interval of length `period`. */
  max?: number;
  period?: Duration;
  /** How long the stage queue pauses when a worker reports throttling. */
  pause?: RateLimitPause;
}

/** How long a stage queue pauses when a worker reports throttling. The first pause lasts `initial`; every further pause doubles, up to `max`. */
export interface RateLimitPause {
  initial: Duration;
  /** Caps the doubling; at least `initial`. */
  max: Duration;
}

/** How many finished runs of a pipeline are kept. At least one of the two must be set. */
export interface HistoryLimit {
  /** How many of the newest succeeded runs are kept. */
  succeeded?: number;
  /** How many of the newest failed and cancelled runs are kept. */
  failed?: number;
}
