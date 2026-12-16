import {
  DNS_LABEL_PATTERN,
  MAX_DNS_LABEL_LENGTH,
  MAX_DNS_SUBDOMAIN_LENGTH,
  isDnsLabel,
  isDnsSubdomain,
} from '../dns.js';
import { scheduleProblem } from './cron.js';
import { parseDuration } from './duration.js';
import type {
  EnvFromSource,
  EnvVar,
  EnvVarSource,
  FileKeySelector,
  KeySelector,
  ObjectFieldSelector,
  PodSecurityContext,
  ResourceFieldSelector,
  SecurityContext,
} from './core-v1.js';
import type {
  Backoff,
  HistoryLimit,
  Pipeline,
  RateLimit,
  RateLimitPause,
  Retry,
  Stage,
  StageWorker,
} from './types.js';

// The bounds below are the CRD's markers in api/v1alpha1/pipeline_types.go.
const maxStages = 64;
const maxBatchSize = 10_000;
const maxAttempts = 100;
const maxPercent = 100;
const maxCapacity = 1024;
const maxDurationLength = 32;
const maxLabelPart = 63;

const labelName = /^[A-Za-z0-9]([-A-Za-z0-9_.]*[A-Za-z0-9])?$/;

/** The Kubernetes label value rule: empty, or a name of at most 63 characters. */
const isLabelValue = (text: string): boolean =>
  text === '' || (text.length <= maxLabelPart && labelName.test(text));

/** The Kubernetes rule for label and annotation keys: a name of at most 63 characters, optionally preceded by a DNS subdomain and a slash. */
function isQualifiedName(text: string): boolean {
  const slash = text.indexOf('/');
  const prefix = slash < 0 ? undefined : text.slice(0, slash);
  const name = slash < 0 ? text : text.slice(slash + 1);
  if (prefix !== undefined && !isDnsSubdomain(prefix)) return false;
  return name !== '' && name.length <= maxLabelPart && labelName.test(name);
}

const quote = (text: string): string => JSON.stringify(text);

/** Starts the names of the variables the orchestrator sets on managed workers; its values win over `worker.env`. */
const reservedEnvPrefix = 'CELLO_';
const envSourceNames = 'secretKeyRef, configMapKeyRef, fieldRef, resourceFieldRef and fileKeyRef';
const byteDivisors = [
  '1',
  '1k',
  '1M',
  '1G',
  '1T',
  '1P',
  '1E',
  '1Ki',
  '1Mi',
  '1Gi',
  '1Ti',
  '1Pi',
  '1Ei',
];
const envFieldPaths = [
  'metadata.name',
  'metadata.namespace',
  'metadata.uid',
  'spec.nodeName',
  'spec.serviceAccountName',
  'status.hostIP',
  'status.hostIPs',
  'status.podIP',
  'status.podIPs',
];
const envResources = [
  'limits.cpu',
  'limits.memory',
  'limits.ephemeral-storage',
  'requests.cpu',
  'requests.memory',
  'requests.ephemeral-storage',
];

/** The Kubernetes rule for Secret and ConfigMap keys. */
function isConfigKey(text: string): boolean {
  return (
    text.length <= MAX_DNS_SUBDOMAIN_LENGTH &&
    /^[A-Za-z0-9._-]+$/.test(text) &&
    text !== '.' &&
    !text.startsWith('..')
  );
}

/** Whether `path` is a downward API field usable in an environment variable. */
function isEnvFieldPath(path: string): boolean {
  if (envFieldPaths.includes(path)) return true;
  if (!path.endsWith("']")) return false;
  const rest = path.slice(0, -2);
  const split = rest.indexOf("['");
  if (split < 0) return false;
  const field = rest.slice(0, split);
  const key = rest.slice(split + 2);
  if (field === 'metadata.labels') return isQualifiedName(key);
  // Kubernetes lowercases annotation keys before checking them.
  return field === 'metadata.annotations' && isQualifiedName(key.toLowerCase());
}

function isEnvResource(resource: string): boolean {
  return (
    envResources.includes(resource) ||
    resource.startsWith('limits.hugepages-') ||
    resource.startsWith('requests.hugepages-')
  );
}

/** Collects rule breaks with their manifest field paths. */
class Violations {
  readonly problems: string[] = [];
  private readonly pipeline: string;

  constructor(pipeline: string) {
    this.pipeline = pipeline;
  }

  add(path: string, message: string): void {
    this.problems.push(`pipeline: ${this.pipeline}: ${path}: ${message}`);
  }

  /** Checks that `value` is an integer within `[min, max]`. */
  integer(path: string, value: number, min: number, max: number | undefined, label: string): void {
    if (!Number.isInteger(value)) {
      this.add(path, `must be an integer, is ${value}`);
    } else if (value < min || (max !== undefined && value > max)) {
      this.add(path, `${label}, is ${value}`);
    }
  }

  wellFormed(path: string, text: string): void {
    if (!text.isWellFormed()) this.add(path, 'contains a lone surrogate');
  }

  metadata(p: Pipeline): void {
    if (p.name === '') {
      this.add('metadata.name', 'is required');
    } else if (!isDnsSubdomain(p.name)) {
      this.add(
        'metadata.name',
        `${quote(p.name)} is not a DNS-1123 subdomain of at most ${MAX_DNS_SUBDOMAIN_LENGTH} characters`,
      );
    }
    if (p.namespace !== undefined && p.namespace !== '' && !isDnsLabel(p.namespace)) {
      this.add('metadata.namespace', `${quote(p.namespace)} is not a DNS-1123 label`);
    }
    this.labels('metadata.labels', p.labels);
    for (const key of Object.keys(p.annotations ?? {}).sort()) {
      const path = `metadata.annotations[${key}]`;
      if (!isQualifiedName(key)) this.add(path, 'the key is not a Kubernetes qualified name');
      this.wellFormed(path, p.annotations?.[key] ?? '');
    }
  }

  /** Checks the keys and values of a label map. */
  private labels(path: string, labels: Record<string, string> | undefined): void {
    for (const key of Object.keys(labels ?? {}).sort()) {
      const at = `${path}[${key}]`;
      if (!isQualifiedName(key)) {
        this.add(
          at,
          `the key is not a Kubernetes qualified name (optional DNS subdomain prefix and "/", then at most ${maxLabelPart} letters, digits, '-', '_' or '.', starting and ending alphanumeric)`,
        );
      }
      const value = labels?.[key] ?? '';
      if (!isLabelValue(value)) {
        this.add(
          at,
          `${quote(value)} is not a label value (empty, or at most ${maxLabelPart} letters, digits, '-', '_' or '.', starting and ending alphanumeric)`,
        );
      }
    }
  }

  spec(p: Pipeline): void {
    if (p.schedule !== undefined && p.schedule !== '') {
      const problem = scheduleProblem(p.schedule);
      if (problem !== undefined) this.add('spec.schedule', problem);
    }
    const policy: string | undefined = p.concurrencyPolicy;
    if (policy !== undefined && policy !== 'Forbid' && policy !== 'Allow') {
      this.add('spec.concurrencyPolicy', `${quote(policy)} is not Forbid or Allow`);
    }
    this.optionalDuration('spec.runTimeout', p.runTimeout);
    if (p.historyLimit !== undefined) this.historyLimit('spec.historyLimit', p.historyLimit);
    this.stages(p.stages);
  }

  private historyLimit(path: string, h: HistoryLimit): void {
    if (h.succeeded === undefined && h.failed === undefined) {
      this.add(path, 'sets neither succeeded nor failed');
    }
    if (h.succeeded !== undefined) {
      this.integer(`${path}.succeeded`, h.succeeded, 0, undefined, 'must be 0 or more');
    }
    if (h.failed !== undefined) {
      this.integer(`${path}.failed`, h.failed, 0, undefined, 'must be 0 or more');
    }
  }

  private stages(stages: readonly Stage[]): void {
    if (stages.length < 1 || stages.length > maxStages) {
      this.add('spec.stages', `needs 1 to ${maxStages} stages, has ${stages.length}`);
    }
    const seen = new Set<string>();
    for (const [index, stage] of stages.entries()) {
      const path = `spec.stages[${index}]`;
      if (seen.has(stage.name)) this.add(`${path}.name`, `duplicates stage ${quote(stage.name)}`);
      seen.add(stage.name);
      if (index === 0 && stage.fanOut !== undefined) {
        this.add(`${path}.fanOut`, 'the first stage cannot fan out');
      }
      this.stage(path, stage);
    }
  }

  private stage(path: string, s: Stage): void {
    if (!isDnsLabel(s.name)) {
      this.add(
        `${path}.name`,
        `${quote(s.name)} must match ${DNS_LABEL_PATTERN.source} and be at most ${MAX_DNS_LABEL_LENGTH} characters`,
      );
    }
    if (s.image === '') this.add(`${path}.image`, 'is required');
    else this.wellFormed(`${path}.image`, s.image);
    for (const [index, argument] of (s.command ?? []).entries()) {
      this.wellFormed(`${path}.command[${index}]`, argument);
    }
    this.fanOut(path, s);
    this.failurePolicy(path, s);
    if (s.maxParallel !== undefined) {
      this.integer(`${path}.maxParallel`, s.maxParallel, 1, undefined, 'must be 1 or more');
    }
    if (s.retry !== undefined) this.retry(`${path}.retry`, s.retry);
    if (s.rateLimit !== undefined) this.rateLimit(`${path}.rateLimit`, s.rateLimit);
    this.optionalDuration(`${path}.timeout`, s.timeout);
    if (s.worker !== undefined) {
      this.worker(`${path}.worker`, s.worker);
      if (s.worker.mode === 'Job' && s.maxParallel === undefined) {
        this.add(`${path}.maxParallel`, 'is required with worker mode Job');
      }
    }
  }

  private fanOut(path: string, s: Stage): void {
    const fanOut: string | undefined = s.fanOut;
    if (fanOut !== undefined && fanOut !== 'PerItem' && fanOut !== 'PerAvailableWorker') {
      this.add(`${path}.fanOut`, `${quote(fanOut)} is not PerItem or PerAvailableWorker`);
    }
    if (s.batchSize === undefined) return;
    this.integer(`${path}.batchSize`, s.batchSize, 1, maxBatchSize, `must be 1 to ${maxBatchSize}`);
    if (s.fanOut !== 'PerItem')
      this.add(`${path}.batchSize`, 'is only allowed with fanOut PerItem');
  }

  private failurePolicy(path: string, s: Stage): void {
    const policy: string | undefined = s.failurePolicy;
    if (policy === 'Continue') {
      if (s.fanOut === undefined) {
        this.add(`${path}.failurePolicy`, 'Continue is only allowed on a stage with fanOut');
      }
    } else if (policy !== undefined && policy !== 'FailFast') {
      this.add(`${path}.failurePolicy`, `${quote(policy)} is not FailFast or Continue`);
    }
    if (s.maxFailedPercent === undefined) return;
    this.integer(
      `${path}.maxFailedPercent`,
      s.maxFailedPercent,
      0,
      maxPercent,
      `must be 0 to ${maxPercent}`,
    );
    if (s.failurePolicy !== 'Continue') {
      this.add(`${path}.maxFailedPercent`, 'is only allowed with failurePolicy Continue');
    }
  }

  private retry(path: string, r: Retry): void {
    this.integer(
      `${path}.maxAttempts`,
      r.maxAttempts,
      1,
      maxAttempts,
      `must be 1 to ${maxAttempts}`,
    );
    if (r.backoff !== undefined) this.backoff(`${path}.backoff`, r.backoff);
  }

  private backoff(path: string, b: Backoff): void {
    const type: string = b.type;
    if (type !== 'Fixed' && type !== 'Exponential') {
      this.add(`${path}.type`, `${quote(type)} is not Fixed or Exponential`);
    }
    this.requiredDuration(`${path}.initial`, b.initial);
    if (b.max === undefined) return;
    if (b.type !== 'Exponential') this.add(`${path}.max`, 'is only allowed with type Exponential');
    this.duration(`${path}.max`, b.max);
    if (isBefore(b.max, b.initial)) this.add(`${path}.max`, 'must be at least initial');
  }

  private rateLimit(path: string, r: RateLimit): void {
    if ((r.max !== undefined) !== (r.period !== undefined)) {
      this.add(path, 'max and period are set together');
    }
    if (r.max === undefined && r.pause === undefined) {
      this.add(path, 'sets max and period, or pause');
    }
    if (r.max !== undefined) this.integer(`${path}.max`, r.max, 1, undefined, 'must be 1 or more');
    this.optionalDuration(`${path}.period`, r.period);
    if (r.pause !== undefined) this.pause(`${path}.pause`, r.pause);
  }

  private pause(path: string, p: RateLimitPause): void {
    this.requiredDuration(`${path}.initial`, p.initial);
    this.requiredDuration(`${path}.max`, p.max);
    if (isBefore(p.max, p.initial)) this.add(path, 'max must be at least initial');
  }

  private worker(path: string, w: StageWorker): void {
    const job = w.mode === 'Job';
    const mode: string | undefined = w.mode;
    if (mode !== undefined && mode !== 'Deployment' && mode !== 'Job') {
      this.add(`${path}.mode`, `${quote(mode)} is not Deployment or Job`);
    }
    if (w.replicas === undefined && !job) {
      this.add(`${path}.replicas`, 'is required with mode Deployment');
    } else if (w.replicas !== undefined && job) {
      this.add(`${path}.replicas`, 'is not allowed with mode Job');
    } else if (w.replicas !== undefined) {
      const { min, max } = w.replicas;
      this.integer(`${path}.replicas.min`, min, 0, undefined, 'must be 0 or more');
      this.integer(`${path}.replicas.max`, max, 1, undefined, 'must be 1 or more');
      if (min > max) this.add(`${path}.replicas`, `min ${min} is greater than max ${max}`);
    }
    if (w.capacity !== undefined) {
      if (job && w.capacity !== 1) this.add(`${path}.capacity`, 'must be 1 with mode Job');
      else {
        this.integer(`${path}.capacity`, w.capacity, 1, maxCapacity, `must be 1 to ${maxCapacity}`);
      }
    }
    if (w.serviceAccountName !== undefined) {
      this.subdomainName(`${path}.serviceAccountName`, w.serviceAccountName);
    }
    for (const [index, secret] of (w.imagePullSecrets ?? []).entries()) {
      this.subdomainName(`${path}.imagePullSecrets[${index}].name`, secret.name);
    }
    for (const [index, variable] of (w.env ?? []).entries()) {
      this.envVar(`${path}.env[${index}]`, variable);
    }
    for (const [index, source] of (w.envFrom ?? []).entries()) {
      this.envFrom(`${path}.envFrom[${index}]`, source);
    }
    for (const [index, toleration] of (w.tolerations ?? []).entries()) {
      this.wholeNumber(
        `${path}.tolerations[${index}].tolerationSeconds`,
        toleration.tolerationSeconds,
      );
    }
    if (w.terminationGracePeriodSeconds !== undefined) {
      this.integer(
        `${path}.terminationGracePeriodSeconds`,
        w.terminationGracePeriodSeconds,
        0,
        undefined,
        'must be 0 or more',
      );
    }
    this.labels(`${path}.podLabels`, w.podLabels);
    for (const key of Object.keys(w.podAnnotations ?? {}).sort()) {
      if (!isQualifiedName(key)) {
        this.add(`${path}.podAnnotations[${key}]`, 'the key is not a Kubernetes qualified name');
      }
    }
    this.podSecurityContext(`${path}.podSecurityContext`, w.podSecurityContext);
    this.securityContext(`${path}.securityContext`, w.securityContext);
  }

  /** The YAML writer rejects a number that is not an integer; report it with the field path instead. */
  private wholeNumber(path: string, value: number | undefined): void {
    if (value !== undefined && !Number.isInteger(value)) {
      this.add(path, `must be an integer, is ${value}`);
    }
  }

  private podSecurityContext(path: string, c: PodSecurityContext | undefined): void {
    if (c === undefined) return;
    this.wholeNumber(`${path}.fsGroup`, c.fsGroup);
    this.wholeNumber(`${path}.runAsGroup`, c.runAsGroup);
    this.wholeNumber(`${path}.runAsUser`, c.runAsUser);
    for (const [index, group] of (c.supplementalGroups ?? []).entries()) {
      this.wholeNumber(`${path}.supplementalGroups[${index}]`, group);
    }
  }

  private securityContext(path: string, c: SecurityContext | undefined): void {
    if (c === undefined) return;
    this.wholeNumber(`${path}.runAsGroup`, c.runAsGroup);
    this.wholeNumber(`${path}.runAsUser`, c.runAsUser);
  }

  private subdomainName(path: string, name: string): void {
    if (isDnsSubdomain(name)) return;
    this.add(
      path,
      `${quote(name)} is not a DNS-1123 subdomain of at most ${MAX_DNS_SUBDOMAIN_LENGTH} characters`,
    );
  }

  /** Checks a variable name or an `envFrom` prefix. */
  private envName(path: string, text: string): void {
    if (/[^\x20-\x7e]|=/.test(text)) {
      this.add(path, `${quote(text)} must be printable ASCII without '='`);
    }
    if (text.startsWith(reservedEnvPrefix)) {
      this.add(
        path,
        `${quote(text)} starts with CELLO_, which is reserved for the variables the orchestrator sets`,
      );
    }
  }

  private envVar(path: string, e: EnvVar): void {
    if (e.name === '') this.add(`${path}.name`, 'is required');
    else this.envName(`${path}.name`, e.name);
    if (e.valueFrom === undefined) return;
    if (e.value !== undefined && e.value !== '') {
      this.add(`${path}.valueFrom`, 'is not allowed when value is set');
    }
    this.valueFrom(`${path}.valueFrom`, e.valueFrom);
  }

  private valueFrom(path: string, s: EnvVarSource): void {
    const set = [
      s.secretKeyRef,
      s.configMapKeyRef,
      s.fieldRef,
      s.resourceFieldRef,
      s.fileKeyRef,
    ].filter((source) => source !== undefined).length;
    if (set === 0) this.add(path, `sets none of ${envSourceNames}`);
    else if (set > 1) this.add(path, `sets more than one of ${envSourceNames}`);
    if (s.secretKeyRef !== undefined) this.keyRef(`${path}.secretKeyRef`, s.secretKeyRef);
    if (s.configMapKeyRef !== undefined) this.keyRef(`${path}.configMapKeyRef`, s.configMapKeyRef);
    if (s.fieldRef !== undefined) this.fieldRef(`${path}.fieldRef`, s.fieldRef);
    if (s.resourceFieldRef !== undefined) {
      this.resourceFieldRef(`${path}.resourceFieldRef`, s.resourceFieldRef);
    }
    if (s.fileKeyRef !== undefined) this.fileKeyRef(`${path}.fileKeyRef`, s.fileKeyRef);
  }

  private keyRef(path: string, k: KeySelector): void {
    this.subdomainName(`${path}.name`, k.name);
    if (k.key === '') {
      this.add(`${path}.key`, 'is required');
    } else if (!isConfigKey(k.key)) {
      this.add(
        `${path}.key`,
        `${quote(k.key)} is not a Secret or ConfigMap key (at most ${MAX_DNS_SUBDOMAIN_LENGTH} letters, digits, '-', '_' or '.'; not "." and not starting with "..")`,
      );
    }
  }

  private fileKeyRef(path: string, f: FileKeySelector): void {
    for (const [name, value] of [
      ['key', f.key],
      ['path', f.path],
      ['volumeName', f.volumeName],
    ] as const) {
      if (value === '') this.add(`${path}.${name}`, 'is required');
    }
  }

  private fieldRef(path: string, f: ObjectFieldSelector): void {
    if (f.fieldPath === '') {
      this.add(`${path}.fieldPath`, 'is required');
    } else if (!isEnvFieldPath(f.fieldPath)) {
      this.add(
        `${path}.fieldPath`,
        `${quote(f.fieldPath)} is not a supported pod field: metadata.name, metadata.namespace, metadata.uid, spec.nodeName, spec.serviceAccountName, status.hostIP, status.hostIPs, status.podIP, status.podIPs, metadata.labels['<key>'] or metadata.annotations['<key>'] with a qualified-name key`,
      );
    }
  }

  private resourceFieldRef(path: string, r: ResourceFieldSelector): void {
    if (r.resource === '') {
      this.add(`${path}.resource`, 'is required');
      return;
    }
    if (!isEnvResource(r.resource)) {
      this.add(
        `${path}.resource`,
        `${quote(r.resource)} is not one of limits.cpu, limits.memory, limits.ephemeral-storage, requests.cpu, requests.memory, requests.ephemeral-storage, limits.hugepages-<size> or requests.hugepages-<size>`,
      );
      return;
    }
    const divisor = r.divisor;
    if (divisor === undefined || divisor === '') return;
    if (r.resource === 'limits.cpu' || r.resource === 'requests.cpu') {
      if (divisor !== '1m' && divisor !== '1') {
        this.add(
          `${path}.divisor`,
          `${quote(divisor)} is not supported with ${r.resource}; use 1m or 1`,
        );
      }
    } else if (!byteDivisors.includes(divisor)) {
      this.add(
        `${path}.divisor`,
        `${quote(divisor)} is not supported with ${r.resource}; use 1, 1k, 1M, 1G, 1T, 1P, 1E, 1Ki, 1Mi, 1Gi, 1Ti, 1Pi or 1Ei`,
      );
    }
  }

  private envFrom(path: string, e: EnvFromSource): void {
    if (e.prefix !== undefined && e.prefix !== '') this.envName(`${path}.prefix`, e.prefix);
    if (e.secretRef === undefined && e.configMapRef === undefined) {
      this.add(path, 'sets neither secretRef nor configMapRef');
    } else if (e.secretRef !== undefined && e.configMapRef !== undefined) {
      this.add(path, 'sets both secretRef and configMapRef');
    }
    if (e.secretRef !== undefined) this.subdomainName(`${path}.secretRef.name`, e.secretRef.name);
    if (e.configMapRef !== undefined) {
      this.subdomainName(`${path}.configMapRef.name`, e.configMapRef.name);
    }
  }

  /** Checks `value` when it is set; absent means the field is left out. */
  private optionalDuration(path: string, value: string | undefined): void {
    if (value !== undefined) this.duration(path, value);
  }

  private requiredDuration(path: string, value: string | undefined): void {
    if (value === undefined || value === '') {
      this.add(path, 'is required');
      return;
    }
    this.duration(path, value);
  }

  /** The CRD's Duration rules: a duration of at least one second and at most 32 characters. */
  private duration(path: string, value: string): void {
    const seconds = parseDuration(value);
    if (seconds === undefined) {
      this.add(path, `${quote(value)} is not a duration such as "30s", "5m" or "1h30m"`);
    } else if (seconds < 1) {
      this.add(path, `must be at least 1s, is ${value}`);
    } else if (value.length > maxDurationLength) {
      this.add(path, `is ${value.length} characters; the limit is ${maxDurationLength}`);
    }
  }
}

/** Whether both are durations and `later` is shorter than `earlier`. */
function isBefore(later: string | undefined, earlier: string | undefined): boolean {
  if (later === undefined || earlier === undefined) return false;
  const a = parseDuration(later);
  const b = parseDuration(earlier);
  return a !== undefined && b !== undefined && b !== 0 && a < b;
}

/**
 * Reports every rule the pipeline breaks, each as `pipeline: <name>: <manifest path>: <problem>`.
 * An empty list means the manifest satisfies the Pipeline schema and its CEL rules.
 */
export function validatePipeline(p: Pipeline): string[] {
  const violations = new Violations(p.name);
  violations.metadata(p);
  violations.spec(p);
  return violations.problems;
}

/**
 * The deprecations in the pipeline, each as `pipeline: <name>: <manifest path>: <message>`. They
 * do not affect {@link validatePipeline}.
 */
export function pipelineWarnings(p: Pipeline): string[] {
  return p.stages.flatMap((stage, index) =>
    stage.fanOut === 'PerAvailableWorker'
      ? [
          `pipeline: ${p.name}: spec.stages[${index}].fanOut: PerAvailableWorker is deprecated; use PerItem with maxParallel`,
        ]
      : [],
  );
}
