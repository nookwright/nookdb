import { describe, expect, it } from 'vitest';
import { formatCsvRow, parseCsv, type CsvRow } from '../csv.js';

/** The cell values of each parsed row, for compact assertions. */
function values(rows: CsvRow[]): string[][] {
  return rows.map((r) => r.cells.map((c) => c.value));
}

describe('parseCsv', () => {
  it('parses plain rows separated by LF', () => {
    expect(values(parseCsv('a,b\n1,2\n'))).toEqual([
      ['a', 'b'],
      ['1', '2'],
    ]);
  });

  it('accepts CRLF and a missing final newline', () => {
    expect(values(parseCsv('a,b\r\n1,2'))).toEqual([
      ['a', 'b'],
      ['1', '2'],
    ]);
  });

  it('strips a leading UTF-8 byte order mark', () => {
    expect(values(parseCsv('﻿id,name\n1,x\n'))[0]).toEqual(['id', 'name']);
  });

  it('handles quoted cells with commas, escaped quotes and newlines', () => {
    const rows = parseCsv('a,b\n"x, y","say ""hi"""\n"line1\nline2",z\n');
    expect(values(rows)).toEqual([
      ['a', 'b'],
      ['x, y', 'say "hi"'],
      ['line1\nline2', 'z'],
    ]);
  });

  it('keeps CRLF inside a quoted cell verbatim', () => {
    expect(values(parseCsv('a\r\n"one\r\ntwo"\r\n'))[1]).toEqual(['one\r\ntwo']);
  });

  it('tells a quoted empty cell from an unquoted one', () => {
    const [row] = parseCsv('"",,x');
    expect(row?.cells).toEqual([
      { value: '', quoted: true },
      { value: '', quoted: false },
      { value: 'x', quoted: false },
    ]);
  });

  it('records the line each row starts on, counting newlines inside quotes', () => {
    const rows = parseCsv('h\n"a\nb"\nc\r\nd\n');
    expect(rows.map((r) => r.line)).toEqual([1, 2, 4, 5]);
  });

  it('skips blank lines', () => {
    expect(values(parseCsv('a\n\n1\n\r\n2\n'))).toEqual([['a'], ['1'], ['2']]);
  });

  it('returns no rows for an empty input', () => {
    expect(parseCsv('')).toEqual([]);
    expect(parseCsv('﻿')).toEqual([]);
  });

  it('keeps surrounding spaces of unquoted cells', () => {
    expect(values(parseCsv(' a , b '))).toEqual([[' a ', ' b ']]);
  });

  it('rejects an unterminated quoted cell, naming the line it starts on', () => {
    expect(() => parseCsv('a\nx\n"open\nstill')).toThrow(/line 3.*unterminated/i);
  });

  it('rejects text after a closing quote', () => {
    expect(() => parseCsv('a\n"x"y,1')).toThrow(/line 2.*after a closing quote/i);
  });

  it('rejects a quote inside an unquoted cell', () => {
    expect(() => parseCsv('a\n5" screen')).toThrow(/line 2.*quote/i);
  });
});

describe('formatCsvRow', () => {
  it('joins plain cells and ends the row with CRLF', () => {
    expect(formatCsvRow(['a', 'b'])).toBe('a,b\r\n');
  });

  it('writes null as an empty unquoted cell and "" as a quoted empty cell', () => {
    expect(formatCsvRow([null, '', 'x'])).toBe(',"",x\r\n');
  });

  it('quotes cells with commas, quotes, line breaks or edge spaces', () => {
    expect(formatCsvRow(['a,b', 'say "hi"', 'l1\nl2', 'r\r', ' pad'])).toBe(
      '"a,b","say ""hi""","l1\nl2","r\r"," pad"\r\n',
    );
  });

  it('round-trips through parseCsv', () => {
    const cells = ['', 'x, y', '"q"', 'multi\r\nline', ' s ', 'plain', '﻿bom'];
    const [row] = parseCsv(formatCsvRow([...cells, null]));
    expect(row?.cells.map((c) => c.value)).toEqual([...cells, '']);
    expect(row?.cells.at(-1)?.quoted).toBe(false);
    expect(row?.cells[0]?.quoted).toBe(true);
  });
});
