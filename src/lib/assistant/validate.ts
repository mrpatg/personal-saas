/**
 * A small JSON Schema checker for tool inputs.
 *
 * Claude usually sends valid arguments, but "usually" isn't good enough when
 * the arguments decide what gets written. Every tool call is checked against
 * its schema first; if it doesn't match, Claude gets the problems back as an
 * error result and tries again, and nothing runs. (The API's `strict: true`
 * option can enforce schemas on its side too; checking here as well means bad
 * input can never reach the database whatever the model or settings.)
 *
 * Supports the subset our tool schemas use: type (or a list of types), enum,
 * required, properties, additionalProperties: false, minLength, maxLength,
 * minimum, maximum and pattern.
 */
export interface Schema {
  type?: string | string[];
  description?: string;
  enum?: readonly unknown[];
  properties?: Record<string, Schema>;
  required?: readonly string[];
  additionalProperties?: boolean;
  minLength?: number;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
  pattern?: string;
}

function typeOf(v: unknown): string {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  if (typeof v === 'number') return Number.isInteger(v) ? 'integer' : 'number';
  return typeof v;
}

/** Returns a list of problems; empty means the value matches. */
export function validate(value: unknown, schema: Schema, path = 'input'): string[] {
  const errors: string[] = [];
  if (schema.type) {
    const allowed = Array.isArray(schema.type) ? schema.type : [schema.type];
    const actual = typeOf(value);
    const ok = allowed.includes(actual) || (actual === 'integer' && allowed.includes('number'));
    if (!ok) return [`${path} must be ${allowed.join(' or ')}, got ${actual}`];
  }
  if (schema.enum && !schema.enum.includes(value)) errors.push(`${path} must be one of ${schema.enum.map((e) => JSON.stringify(e)).join(', ')}`);
  if (typeof value === 'string') {
    if (schema.minLength != null && value.trim().length < schema.minLength) errors.push(`${path} must not be empty`);
    if (schema.maxLength != null && value.length > schema.maxLength) errors.push(`${path} is longer than ${schema.maxLength} characters`);
    if (schema.pattern && !new RegExp(schema.pattern).test(value)) errors.push(`${path} doesn't match the expected format (${schema.description ?? schema.pattern})`);
  }
  if (typeof value === 'number') {
    if (schema.minimum != null && value < schema.minimum) errors.push(`${path} must be at least ${schema.minimum}`);
    if (schema.maximum != null && value > schema.maximum) errors.push(`${path} must be at most ${schema.maximum}`);
  }
  if (typeOf(value) === 'object' && schema.properties) {
    const obj = value as Record<string, unknown>;
    for (const key of schema.required ?? []) if (obj[key] === undefined) errors.push(`${path}.${key} is required`);
    for (const [key, v] of Object.entries(obj)) {
      const sub = schema.properties[key];
      if (!sub) {
        if (schema.additionalProperties === false) errors.push(`${path}.${key} is not a known field`);
        continue;
      }
      errors.push(...validate(v, sub, `${path}.${key}`));
    }
  }
  return errors;
}
