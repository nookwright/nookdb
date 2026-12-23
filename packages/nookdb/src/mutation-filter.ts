import { NookInvalidArgError } from './errors.js';

function invalid(): never {
  throw new NookInvalidArgError(
    'Mutation filters must be plain objects with JSON values or valid dates. Use {} to match all documents.',
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

// Snapshot once: validating and then stringifying the original would read
// getters twice and let toJSON replace a checked condition with {}.
function snapshot(value: unknown, ancestors: Set<object>): unknown {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value !== 'object' || ancestors.has(value)) return invalid();
  if (value instanceof Date) return Date.prototype.toISOString.call(value);

  ancestors.add(value);
  let result: unknown;
  if (Array.isArray(value)) {
    // Only dense arrays of indexed elements survive JSON serialization.
    const length = value.length;
    if (Reflect.ownKeys(value).length !== length + 1) return invalid();
    const items: unknown[] = [];
    for (let i = 0; i < length; i++) {
      if (!Object.hasOwn(value, i)) return invalid();
      items.push(snapshot(value[i], ancestors));
    }
    result = items;
  } else {
    if (!isRecord(value)) return invalid();
    const fields: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    for (const key of Reflect.ownKeys(value)) {
      if (typeof key !== 'string' || !Object.prototype.propertyIsEnumerable.call(value, key)) {
        return invalid();
      }
      fields[key] = snapshot(value[key], ancestors);
    }
    result = fields;
  }
  ancestors.delete(value);
  return result;
}

/** @internal Shared by collection, transaction and renderer writes. */
export function serializeMutationFilter(filter: unknown): string {
  try {
    if (!isRecord(filter)) return invalid();
    return JSON.stringify(snapshot(filter, new Set()));
  } catch (error) {
    if (error instanceof NookInvalidArgError) throw error;
    return invalid();
  }
}
