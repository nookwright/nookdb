/**
 * A small RFC 4180 CSV reader and writer.
 *
 * Reading accepts CRLF, LF or CR line breaks, strips a leading UTF-8 byte
 * order mark, and skips blank lines. Quoted cells may contain commas,
 * line breaks and doubled quotes (`""`). Each cell remembers whether it was
 * quoted, so callers can tell `""` (an empty string) from an empty
 * unquoted cell (no value). Malformed input (an unterminated quote, text
 * after a closing quote, a quote inside an unquoted cell) is rejected with
 * the line number.
 *
 * Writing quotes a cell only when it has to (and always for an empty
 * string), and ends every row with CRLF.
 */

export interface CsvCell {
  value: string;
  /** `true` when the cell was written in double quotes. */
  quoted: boolean;
}

export interface CsvRow {
  cells: CsvCell[];
  /** The 1-based line the row starts on. */
  line: number;
}

export class CsvSyntaxError extends Error {
  constructor(
    readonly line: number,
    reason: string,
  ) {
    super(`CSV syntax error on line ${line}: ${reason}`);
    this.name = 'CsvSyntaxError';
  }
}

const QUOTE = 34; // "
const COMMA = 44; // ,
const LF = 10;
const CR = 13;

export function parseCsv(input: string): CsvRow[] {
  const text = input.charCodeAt(0) === 0xfeff ? input.slice(1) : input;
  const rows: CsvRow[] = [];
  const n = text.length;
  let i = 0;
  let line = 1;

  while (i < n) {
    const rowLine = line;
    const cells: CsvCell[] = [];
    let endOfRow = false;

    while (!endOfRow) {
      if (text.charCodeAt(i) === QUOTE) {
        const startLine = line;
        let value = '';
        let chunkStart = i + 1;
        let j = i + 1;
        for (;;) {
          if (j >= n) throw new CsvSyntaxError(startLine, 'unterminated quoted cell');
          const c = text.charCodeAt(j);
          if (c === QUOTE) {
            if (text.charCodeAt(j + 1) === QUOTE) {
              value += text.slice(chunkStart, j + 1);
              j += 2;
              chunkStart = j;
              continue;
            }
            value += text.slice(chunkStart, j);
            j += 1;
            break;
          }
          if (c === LF || (c === CR && text.charCodeAt(j + 1) !== LF)) line += 1;
          j += 1;
        }
        cells.push({ value, quoted: true });
        i = j;
        const next = text.charCodeAt(i);
        if (i < n && next !== COMMA && next !== LF && next !== CR) {
          throw new CsvSyntaxError(line, 'unexpected text after a closing quote');
        }
      } else {
        let j = i;
        while (j < n) {
          const c = text.charCodeAt(j);
          if (c === COMMA || c === LF || c === CR) break;
          if (c === QUOTE) {
            throw new CsvSyntaxError(
              line,
              'unexpected quote in an unquoted cell (quote the whole cell and double the quote)',
            );
          }
          j += 1;
        }
        cells.push({ value: text.slice(i, j), quoted: false });
        i = j;
      }

      // After a cell: a comma (another cell), a line break or the end.
      const c = text.charCodeAt(i);
      if (c === COMMA) {
        i += 1;
      } else {
        if (c === CR) i += text.charCodeAt(i + 1) === LF ? 2 : 1;
        else if (c === LF) i += 1;
        if (c === CR || c === LF) line += 1;
        endOfRow = true;
      }
    }

    const only = cells[0];
    const blank = cells.length === 1 && only !== undefined && !only.quoted && only.value === '';
    if (!blank) rows.push({ cells, line: rowLine });
  }
  return rows;
}

const NEEDS_QUOTES = /[",\r\n]|^\s|\s$/;

/**
 * Formats one row. `null` / `undefined` become an empty unquoted cell; an
 * empty string becomes `""`.
 */
export function formatCsvRow(cells: readonly (string | null | undefined)[]): string {
  const out = cells.map((cell) => {
    if (cell === null || cell === undefined) return '';
    if (cell === '' || NEEDS_QUOTES.test(cell)) return `"${cell.replace(/"/g, '""')}"`;
    return cell;
  });
  return out.join(',') + '\r\n';
}
