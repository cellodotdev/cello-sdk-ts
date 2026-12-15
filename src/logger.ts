/** Structured logging the SDK writes through. Fields use snake_case keys. */
export interface Logger {
  /** Detail for debugging. */
  debug(msg: string, fields?: Record<string, unknown>): void;
  /** Normal events: a registration, a task claimed or reported. */
  info(msg: string, fields?: Record<string, unknown>): void;
  /** A problem the worker recovers from. */
  warn(msg: string, fields?: Record<string, unknown>): void;
  /** A problem the worker cannot recover from. */
  error(msg: string, fields?: Record<string, unknown>): void;
}

/** The levels of a {@link Logger}, from the most to the least verbose. */
export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

/** Options of {@link jsonLogger}. */
export interface JsonLoggerOptions {
  /** Lowest level written. Default `info`. */
  level?: LogLevel;
  /** Receives each line, newline included. Default: standard error. */
  write?: (line: string) => void;
}

const levels: Record<LogLevel, number> = { debug: 0, info: 1, warn: 2, error: 3 };

function replacer(_key: string, value: unknown): unknown {
  return value instanceof Error ? value.message : value;
}

/** A logger that writes one JSON object per line: `{"time":…,"level":…,"msg":…,…fields}`. */
export function jsonLogger(options: JsonLoggerOptions = {}): Logger {
  const threshold = levels[options.level ?? 'info'];
  const write = options.write ?? ((line: string) => void process.stderr.write(line));
  const log = (level: LogLevel, msg: string, fields?: Record<string, unknown>): void => {
    if (levels[level] < threshold) return;
    const time = new Date().toISOString();
    write(JSON.stringify({ time, level, msg, ...fields }, replacer) + '\n');
  };
  return {
    debug: (msg, fields) => log('debug', msg, fields),
    info: (msg, fields) => log('info', msg, fields),
    warn: (msg, fields) => log('warn', msg, fields),
    error: (msg, fields) => log('error', msg, fields),
  };
}

const nothing = (): void => undefined;

/** A logger that discards everything. */
export const silentLogger: Logger = {
  debug: nothing,
  info: nothing,
  warn: nothing,
  error: nothing,
};

/** A logger that adds `fields` to every call; the fields of a call win. */
export function withFields(logger: Logger, fields: Record<string, unknown>): Logger {
  return {
    debug: (msg, extra) => logger.debug(msg, { ...fields, ...extra }),
    info: (msg, extra) => logger.info(msg, { ...fields, ...extra }),
    warn: (msg, extra) => logger.warn(msg, { ...fields, ...extra }),
    error: (msg, extra) => logger.error(msg, { ...fields, ...extra }),
  };
}
