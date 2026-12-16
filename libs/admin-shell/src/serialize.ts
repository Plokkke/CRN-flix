/*
 * Turns whatever a script returns into readable JSON text. These functions run inside the target
 * process (their source is injected by `script.ts`), so they reference nothing but each other.
 */

export function toPlainObject(input: object, depth: number, seen: WeakSet<object>): unknown {
  const nested = (item: unknown): unknown => toPlain(item, depth + 1, seen);
  if (input instanceof Date) {
    return input.toISOString();
  }
  if (input instanceof Error) {
    return { error: input.name, message: input.message, stack: input.stack };
  }
  if (Buffer.isBuffer(input)) {
    return `[Buffer ${input.length} bytes]`;
  }
  if (input instanceof Map) {
    return { Map: [...input.entries()].map(([key, item]) => [nested(key), nested(item)]) };
  }
  if (input instanceof Set || Array.isArray(input)) {
    return [...input].map(nested);
  }
  const className = input.constructor?.name;
  const fields = Object.entries(input).map(([key, item]) => [key, nested(item)]);
  return Object.fromEntries(className && className !== 'Object' ? [['__class', className], ...fields] : fields);
}

export function toPlain(input: unknown, depth: number, seen: WeakSet<object>): unknown {
  if (typeof input === 'bigint') {
    return `${input}n`;
  }
  if (typeof input === 'function') {
    return `[Function ${input.name || 'anonymous'}]`;
  }
  if (typeof input === 'symbol' || input === undefined) {
    return String(input);
  }
  if (input === null || typeof input !== 'object') {
    return input;
  }
  if (seen.has(input)) {
    return '[Seen above]';
  }
  if (depth >= 8) {
    return `[${input.constructor?.name ?? 'Object'} …]`;
  }
  seen.add(input);
  return toPlainObject(input, depth, seen);
}

export function toJsonText(value: unknown, maxLength: number): string {
  const text = JSON.stringify(toPlain(value, 0, new WeakSet()), null, 2) ?? 'undefined';
  return text.length > maxLength ? `${text.slice(0, maxLength)}\n… (${text.length - maxLength} more characters)` : text;
}

export const SERIALIZER_SOURCE = [toPlainObject, toPlain, toJsonText].map(String).join('\n');
