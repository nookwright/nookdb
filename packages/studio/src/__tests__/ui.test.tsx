// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { render } from 'preact';
import { act } from 'preact/test-utils';
import { open } from 'nookdb';
import { createStudioSource } from '../source/create-source.js';
import { httpSource } from '../ui/sources/http.js';
import { App } from '../ui/app.js';
import { eventually, post, schema, user } from './fixtures/schema.js';

// jsdom has no layout, so no scrollIntoView.
Element.prototype.scrollIntoView = function scrollIntoView() {};

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanup.splice(0).reverse()) c();
});

async function mount(write = false) {
  const db = await open(':memory:', { schema });
  cleanup.push(() => db.close());
  await db.users.insertMany([user(1), user(2), user(3)]);
  await db.posts.insertMany([post(1, 'u01')]);
  const source = await createStudioSource(db, { schema, mode: 'offline', title: 'app.db', write });
  cleanup.push(() => source.close());
  const info = await source.info();
  const root = document.createElement('div');
  document.body.append(root);
  location.hash = '#users';
  await act(() => {
    render(<App source={source} info={info} schema={schema} />, root);
  });
  cleanup.push(() => {
    render(null, root);
    root.remove();
  });
  return { db, root };
}

const text = (el: Element | null): string => el?.textContent?.replace(/\s+/g, ' ').trim() ?? '';
const rowIds = (root: Element): string[] =>
  [...root.querySelectorAll('.grid tbody tr td.id')].map((td) => text(td));

function key(k: string, target: EventTarget = window): void {
  target.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true }));
}

function type(input: HTMLInputElement, value: string): void {
  input.value = value;
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

describe('Studio UI', () => {
  it('lists collections with counts and shows the documents', async () => {
    const { root } = await mount();
    await eventually(() => expect(rowIds(root)).toEqual(['u01', 'u02', 'u03']));
    const names = [...root.querySelectorAll('.colls .name')].map(text);
    expect(names).toEqual(['posts', 'users']);
    await eventually(() =>
      expect([...root.querySelectorAll('.colls .n')].map(text)).toEqual(['1', '3']),
    );
    expect(text(root.querySelector('.chip.ro'))).toBe('read-only');
    expect(text(root.querySelector('.pager'))).toContain('1–3 of 3');
  });

  it('filters with a JSON filter and explains a bad one', async () => {
    const { root } = await mount();
    await eventually(() => expect(rowIds(root)).toHaveLength(3));
    const input = root.querySelector<HTMLInputElement>('.toolbar input')!;
    await act(() => type(input, '{"rol": "admin"}'));
    await eventually(() =>
      expect(text(root.querySelector('.hint-line'))).toMatch(/unknown field 'rol'/),
    );
    expect(root.querySelector('.field.bad')).not.toBeNull();
    await act(() => type(input, '{"role": "admin"}'));
    await act(() => key('Enter', input));
    await eventually(() => expect(rowIds(root)).toEqual(['u03']));
  });

  it('updates the table when the database changes', async () => {
    const { root, db } = await mount();
    await eventually(() => expect(rowIds(root)).toHaveLength(3));
    await db.users.insert(user(4));
    await eventually(() => expect(rowIds(root)).toEqual(['u01', 'u02', 'u03', 'u04']));
    await eventually(() => expect(root.querySelector('.grid tr.flash')).not.toBeNull());
    await eventually(() => expect(text(root.querySelector('.status .tick'))).toContain('users'));
  });

  it('opens a document read-only from the keyboard', async () => {
    const { root } = await mount();
    await eventually(() => expect(rowIds(root)).toHaveLength(3));
    await act(() => key('j'));
    await act(() => key('j'));
    await act(() => key('Enter'));
    await eventually(() => expect(root.querySelector('.drawer textarea')).not.toBeNull());
    const area = root.querySelector<HTMLTextAreaElement>('.drawer textarea')!;
    await eventually(() => expect(area.value).toContain('"id": "u02"'));
    expect(area.readOnly).toBe(true);
    expect(text(root.querySelector('.ro-note'))).toContain('--write');
    expect(root.querySelector('.drawer .btn')).toBeNull();
  });

  it('validates edits against the schema before saving', async () => {
    const { root, db } = await mount(true);
    await eventually(() => expect(rowIds(root)).toHaveLength(3));
    root.querySelector<HTMLElement>('.grid tbody tr')!.click();
    await eventually(() =>
      expect(root.querySelector<HTMLTextAreaElement>('.drawer textarea')!.value).toContain('u01'),
    );
    const area = root.querySelector<HTMLTextAreaElement>('.drawer textarea')!;
    const doc = JSON.parse(area.value) as Record<string, unknown>;
    await act(() => {
      area.value = JSON.stringify({ ...doc, email: 'not-an-email' });
      area.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await eventually(() => expect(text(root.querySelector('.issues'))).toContain('email'));
    const save = [...root.querySelectorAll<HTMLButtonElement>('.drawer footer .btn')].find(
      (b) => text(b) === 'Save',
    )!;
    expect(save.disabled).toBe(true);
    await act(() => {
      area.value = JSON.stringify({ ...doc, name: 'Ada' });
      area.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await eventually(() =>
      expect(text(root.querySelector('.issues'))).toContain('valid against the schema'),
    );
    await eventually(() => expect(save.disabled).toBe(false));
    await act(() => save.click());
    await eventually(async () => expect((await db.users.findOne({ id: 'u01' }))!.name).toBe('Ada'));
  });

  it('switches tabs with number keys: schema and explain', async () => {
    const { root } = await mount();
    await eventually(() => expect(rowIds(root)).toHaveLength(3));
    await act(() => key('3'));
    const fieldNames = [...root.querySelectorAll('.fields td.name')].map(text);
    expect(fieldNames).toContain('email');
    expect(text(root.querySelector('.fields'))).toContain('searchable');
    await act(() => key('2'));
    await eventually(() => expect(text(root.querySelector('.verdict'))).toMatch(/full scan/i));
  });
});

describe('offline Studio event stream', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each(['open', 'error', 'close'])(
    'orders the first edit after stream startup (%s)',
    async (event) => {
      const stream = new EventTarget();
      vi.stubGlobal(
        'EventSource',
        class {
          addEventListener = stream.addEventListener.bind(stream);
          removeEventListener = stream.removeEventListener.bind(stream);
          close() {}
        },
      );
      const request = vi.fn(() =>
        Promise.resolve({ json: () => Promise.resolve({ ok: true, value: true }) }),
      );
      vi.stubGlobal('fetch', request);
      const source = httpSource(new URL('http://localhost/test/'));
      source.changes(() => {});
      const writing = source.remove('users', 'u01');
      await source.info();
      expect(request).toHaveBeenCalledTimes(1);
      if (event === 'close') source.close();
      else stream.dispatchEvent(new Event(event));
      await expect(writing).resolves.toBe(true);
      expect(request).toHaveBeenCalledTimes(2);
      source.close();
    },
  );
});
