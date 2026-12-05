/**
 * Condition-based waiting for the bridge tests.
 *
 * Host work goes through the async native binding, so how long it takes
 * depends on machine load. Tests wait for the envelope or state they are
 * about to assert on instead of sleeping a fixed time.
 */
import { vi } from 'vitest';
import type { Envelope } from '../../shared/wire.js';

/** Upper bound for any single wait; generous so a loaded machine still passes. */
export const WAIT_OPTIONS = { timeout: 5_000, interval: 5 } as const;

/** Anything that records the envelopes posted to it (the memory transport stubs). */
export interface EnvelopeLog {
  sent: Envelope[];
}

/** A memory server transport that can also be driven by the test. */
export interface DrivableLog extends EnvelopeLog {
  inject(env: Envelope): void;
}

export type ResponseEnvelope = Extract<Envelope, { type: 'response' }>;

/** Retries `assertion` until it stops throwing (or returns), then yields its result. */
export function eventually<R>(assertion: () => R): Promise<R> {
  return vi.waitFor(assertion, WAIT_OPTIONS);
}

/** Resolves with the first posted envelope matching `predicate`. */
export function waitForEnvelope<E extends Envelope>(
  t: EnvelopeLog,
  predicate: (e: Envelope) => e is E,
  what?: string,
): Promise<E>;
export function waitForEnvelope(
  t: EnvelopeLog,
  predicate: (e: Envelope) => boolean,
  what?: string,
): Promise<Envelope>;
export function waitForEnvelope(
  t: EnvelopeLog,
  predicate: (e: Envelope) => boolean,
  what = 'a matching envelope',
): Promise<Envelope> {
  return eventually(() => {
    const found = t.sent.find(predicate);
    if (found === undefined) throw new Error(`still waiting for ${what}`);
    return found;
  });
}

/** Resolves once at least `n` posted envelopes match `predicate`; yields all matches. */
export function waitForEnvelopes(
  t: EnvelopeLog,
  predicate: (e: Envelope) => boolean,
  n: number,
): Promise<Envelope[]> {
  return eventually(() => {
    const found = t.sent.filter(predicate);
    if (found.length < n) {
      throw new Error(`still waiting: ${String(found.length)} of ${String(n)} envelopes`);
    }
    return found;
  });
}

/** Resolves with the `response` envelope answering request `id`. */
export function waitForResponse(t: EnvelopeLog, id: string): Promise<ResponseEnvelope> {
  return waitForEnvelope(
    t,
    (e): e is ResponseEnvelope => e.type === 'response' && e.id === id,
    `the response to ${id}`,
  );
}

/** Resolves with the host's `hello-ack`. */
export function waitForHelloAck(t: EnvelopeLog): Promise<Envelope> {
  return waitForEnvelope(t, (e) => e.type === 'hello-ack', 'hello-ack');
}

let roundTrips = 0;

/**
 * Sends a valid `count` query and waits for its answer. The host validates
 * and routes each envelope synchronously as it arrives, so once this answer
 * is posted every envelope injected before it has been handled. Use it as
 * the positive signal before asserting that an earlier envelope produced
 * nothing.
 */
export async function roundTrip(t: DrivableLog, collection = 'users'): Promise<void> {
  roundTrips += 1;
  const id = `round-trip-${String(roundTrips)}`;
  t.inject({ type: 'query', id, collection, op: 'count', argsJson: '{}' });
  const r = await waitForResponse(t, id);
  if (!r.ok) throw new Error(`round trip failed: ${r.error.kind} ${r.error.message}`);
}

/**
 * A short bounded window for negative assertions ("nothing else arrives").
 * Only call it after a positive signal proved the work in question already
 * ran, so the window just catches stragglers instead of waiting for work.
 */
export function quietPeriod(ms = 100): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
