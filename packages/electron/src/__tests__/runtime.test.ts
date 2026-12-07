// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest';
import { inElectron } from '../shared/runtime.js';

describe('inElectron', () => {
  const versions = process.versions as Record<string, string | undefined>;
  const original = versions['electron'];

  afterEach(() => {
    if (original === undefined) delete versions['electron'];
    else versions['electron'] = original;
  });

  it('is false in plain Node, so the electron npm package is never loaded there', () => {
    delete versions['electron'];
    expect(inElectron()).toBe(false);
  });

  it('is true when process.versions.electron is set', () => {
    versions['electron'] = '45.0.0';
    expect(inElectron()).toBe(true);
  });
});
