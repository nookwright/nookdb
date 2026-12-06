import { describe, expect, it } from 'vitest';
import { studioMayRun } from '../electron/access.js';

describe('Studio window access', () => {
  it('lets a read-only Studio window read', () => {
    for (const kind of [
      'find',
      'findOne',
      'count',
      'aggregate',
      'search',
      'subscribe',
      'changes',
      'watchHistory',
      'getAttachment',
    ]) {
      expect(studioMayRun(kind, false), kind).toBe(true);
    }
  });

  it('refuses every write to a read-only Studio window, attachments included', () => {
    for (const kind of [
      'insert',
      'insertMany',
      'upsert',
      'update',
      'delete',
      'undo',
      'redo',
      'clearUndo',
      'putAttachment',
      'removeAttachment',
    ]) {
      expect(studioMayRun(kind, false), kind).toBe(false);
    }
  });

  it('refuses an operation kind it does not know when read-only', () => {
    expect(studioMayRun('somethingNew', false)).toBe(false);
  });

  it('lets a writable Studio window do everything', () => {
    for (const kind of ['insert', 'putAttachment', 'removeAttachment', 'clearUndo', 'find']) {
      expect(studioMayRun(kind, true), kind).toBe(true);
    }
  });
});
