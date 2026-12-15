import { scheduleProblem } from './cron.js';
import { parseDuration } from './duration.js';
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
const maxNameLength = 63;
const maxSubdomain = 253;
const maxLabelPart = 63;

/** The grammar of stage names, which are also task names, and of namespaces. */
const dnsLabel = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/;
const labelName = /^[A-Za-z0-9]([-A-Za-z0-9_.]*[A-Za-z0-9])?$/;

const isDnsLabel = (text: string): boolean => text.length <= maxNameLength && dnsLabel.test(text);

/** A DNS-1123 subdomain: dot-separated labels, each a DNS-1123 label, within 253 characters. */
const isSubdomain = (text: string): boolean =>
  text.length <= maxSubdomain && text.split('.').every(isDnsLabel);

/** The Kubernetes label value rule: empty, or a name of at most 63 characters. */
const isLabelValue = (text: string): boolean =>
  text === '' || (text.length <= maxLabelPart && labelName.test(text));

/** The Kubernetes rule for label and annotation keys: a name of at most 63 characters, optionally preceded by a DNS subdomain and a slash. */
function isQualifiedName(text: string): boolean {
  const slash = text.indexOf('/');
  const prefix = slash < 0 ? undefined : text.slice(0, slash);
  const name = slash < 0 ? text : text.slice(slash + 1);
  if (prefix !== undefined && !isSubdomain(prefix)) return false;
  return name !== '' && name.length <= maxLabelPart && labelName.test(name);
}

const quote = (text: string): string => JSON.stringify(text);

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
    } else if (!isSubdomain(p.name)) {
      this.add(
        'metadata.name',
        `${quote(p.name)} is not a DNS-1123 subdomain of at most ${maxSubdomain} characters`,
      );
    }
    if (p.namespace !== undefined && p.namespace !== '' && !isDnsLabel(p.namespace)) {
      this.add('metadata.namespace', `${quote(p.namespace)} is not a DNS-1123 label`);
    }
    for (const key of Object.keys(p.labels ?? {}).sort()) {
      const path = `metadata.labels[${key}]`;
      if (!isQualifiedName(key)) {
        this.add(
          path,
          `the key is not a Kubernetes qualified name (optional DNS subdomain prefix and "/", then at most ${maxLabelPart} letters, digits, '-', '_' or '.', starting and ending alphanumeric)`,
        );
      }
      const value = p.labels?.[key] ?? '';
      if (!isLabelValue(value)) {
        this.add(
          path,
          `${quote(value)} is not a label value (empty, or at most ${maxLabelPart} letters, digits, '-', '_' or '.', starting and ending alphanumeric)`,
        );
      }
    }
    for (const key of Object.keys(p.annotations ?? {}).sort()) {
      const path = `metadata.annotations[${key}]`;
      if (!isQualifiedName(key)) this.add(path, 'the key is not a Kubernetes qualified name');
      this.wellFormed(path, p.annotations?.[key] ?? '');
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
        `${quote(s.name)} must match ${dnsLabel.source} and be at most ${maxNameLength} characters`,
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
    if (s.worker !== undefined) this.worker(`${path}.worker`, s.worker);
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
    const { min, max } = w.replicas;
    this.integer(`${path}.replicas.min`, min, 0, undefined, 'must be 0 or more');
    this.integer(`${path}.replicas.max`, max, 1, undefined, 'must be 1 or more');
    if (min > max) this.add(`${path}.replicas`, `min ${min} is greater than max ${max}`);
    if (w.capacity !== undefined) {
      this.integer(`${path}.capacity`, w.capacity, 1, maxCapacity, `must be 1 to ${maxCapacity}`);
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
