// The manifest is written by a small emitter instead of a YAML library: the SDK takes no
// dependencies (docs/adr/0001-zero-dependency-core.md) and the shape is fixed. The output is
// block style, two-space indented, with every string double-quoted.

/** An ordered list of fields; the order is the order of the manifest. */
export type Mapping = Field[];

export interface Field {
  /** A literal field name, or the raw text of a user map key. */
  key: string;
  /** The key is user-supplied and is quoted when written. */
  userKey: boolean;
  value: Value;
}

/** A list of scalars or mappings. */
export type Sequence = (string | number | Mapping)[];

export type Value = string | number | boolean | Mapping | Sequence;

export const put = (mapping: Mapping, key: string, value: Value): void => {
  mapping.push({ key, userKey: false, value });
};

/**
 * Adds an entry whose key comes from the user. Keys are quoted like values so that a key such as
 * `yes` or one containing a colon stays a plain string.
 */
export const putUser = (mapping: Mapping, key: string, value: Value): void => {
  mapping.push({ key, userKey: true, value });
};

/** Renders `text` as a double-quoted YAML scalar: JSON escaping, plus the characters YAML and terminals show invisibly or reject. */
export function quote(text: string): string {
  if (!text.isWellFormed()) throw new Error('string is not well-formed UTF-16');
  // C1 controls and DEL, the line and paragraph separators, the BOM, and U+FFFE and U+FFFF,
  // which YAML reads as invalid characters.
  return JSON.stringify(text).replace(
    /[\u007f-\u009f\u2028\u2029\ufeff\ufffe\uffff]/g,
    (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
}

/** Writes `mapping` with its keys at column `indent`; `lead` replaces the indentation of the first line, which is how a sequence item's `- ` joins its first key. */
function writeMapping(out: string[], mapping: Mapping, indent: number, lead: string): void {
  for (const [index, field] of mapping.entries()) {
    const prefix = index === 0 && lead !== '' ? lead : ' '.repeat(indent);
    writeField(out, prefix, indent, field);
  }
}

function writeField(out: string[], prefix: string, indent: number, field: Field): void {
  const key = field.userKey ? quote(field.key) : field.key;
  const { value } = field;
  switch (typeof value) {
    case 'string':
      out.push(`${prefix}${key}: ${quote(value)}\n`);
      return;
    case 'number':
      out.push(`${prefix}${key}: ${integer(value, key)}\n`);
      return;
    case 'boolean':
      out.push(`${prefix}${key}: ${value}\n`);
      return;
    default:
      break;
  }
  if (value.length === 0) return; // an empty mapping or sequence is left out
  out.push(`${prefix}${key}:\n`);
  if (isSequence(value)) writeSequence(out, value, indent + 2);
  else writeMapping(out, value, indent + 2, '');
}

function integer(value: number, what: string): string {
  if (!Number.isInteger(value)) throw new Error(`yaml: ${what}: ${value} is not an integer`);
  return String(value);
}

function isSequence(value: Mapping | Sequence): value is Sequence {
  return value.every(
    (item) => typeof item === 'string' || typeof item === 'number' || Array.isArray(item),
  );
}

/** Writes `items` with their `- ` at column `indent`. */
function writeSequence(out: string[], items: Sequence, indent: number): void {
  const dash = `${' '.repeat(indent)}- `;
  for (const item of items) {
    if (typeof item === 'string') out.push(`${dash}${quote(item)}\n`);
    else if (typeof item === 'number') out.push(`${dash}${integer(item, 'sequence item')}\n`);
    else writeMapping(out, item, indent + 2, dash);
  }
}

/** Renders a document: the top-level mapping with its keys at column 0. */
export function writeDocument(mapping: Mapping): string {
  const out: string[] = [];
  writeMapping(out, mapping, 0, '');
  return out.join('');
}
