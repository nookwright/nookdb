import type { JSX } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import type { AggregatePlan, QueryPlan, SearchPlan } from 'nookdb/schema';
import { describeError } from '../../source/errors.js';
import { parseAggregateSpec } from '../../source/filter.js';
import type {
  AggregateResult,
  CollectionInfo,
  ExplainResult,
  StudioSource,
  TableQuery,
} from '../../source/types.js';
import { num, preview } from '../util.js';
import { Label, Ring } from './bits.js';

const KIND_TEXT: Readonly<Record<QueryPlan['kind'], string>> = {
  id: 'id lookup',
  eq: 'equality lookup',
  in: 'lookup of each value',
  range: 'range scan',
  prefix: 'prefix scan',
  ordered: 'read in index order',
  scan: 'reads every document',
};

function indexName(index: QueryPlan['index']): string | null {
  if (index === null) return null;
  return typeof index === 'string' ? index : index.join(' + ');
}

function sameIndex(fields: string[], index: QueryPlan['index']): boolean {
  if (index === null) return false;
  const used = typeof index === 'string' ? [index] : [...index];
  return used.length === fields.length && used.every((f, i) => f === fields[i]);
}

/** Fields of a filter that no index leads with: the ones worth indexing. */
function unindexedFilterFields(coll: CollectionInfo, query: TableQuery): string[] {
  const fields = Object.keys(query.filter ?? {}).filter((k) => !k.startsWith('$'));
  return fields.filter((f) => f !== coll.idField && !coll.indexes.some((ix) => ix.fields[0] === f));
}

function Fact({ label, value }: { label: string; value: string | number | boolean }) {
  const text =
    typeof value === 'boolean'
      ? value
        ? 'yes'
        : 'no'
      : typeof value === 'number'
        ? num(value)
        : value;
  return (
    <div>
      <small>{label}</small>
      <b class={value === false ? 'no' : ''}>{text}</b>
    </div>
  );
}

function FindVerdict({
  plan,
  coll,
  query,
}: {
  plan: QueryPlan | AggregatePlan;
  coll: CollectionInfo;
  query: TableQuery;
}) {
  const name = indexName(plan.index);
  const suggest = plan.kind === 'scan' ? unindexedFilterFields(coll, query) : [];
  return (
    <div class={`verdict${name === null && plan.kind !== 'id' ? ' scan' : ''}`}>
      <small>{name === null ? 'no index' : 'index'}</small>
      <span class="big">
        {plan.kind === 'id' ? coll.idField : (name ?? 'full scan')}
        <Ring key={JSON.stringify(plan)} />
      </span>
      <span class="kind">{KIND_TEXT[plan.kind]}</span>
      {suggest.length > 0 && (
        <span class="note">
          every document is read — <code>.index('{suggest[0]}')</code> would make this a lookup
        </span>
      )}
      {plan.kind === 'scan' &&
        suggest.length === 0 &&
        Object.keys(query.filter ?? {}).length === 0 && (
          <span class="note">no filter: reading every document is the plan</span>
        )}
      {'sortedByIndex' in plan &&
        query.sort !== undefined &&
        query.sort.length > 0 &&
        !plan.sortedByIndex && <span class="note">sorted after reading, not by the index</span>}
    </div>
  );
}

function SearchVerdict({ plan }: { plan: SearchPlan }) {
  return (
    <>
      <div class="verdict">
        <small>full-text index</small>
        <span class="big">
          {plan.fields.join(' + ')}
          <Ring key={JSON.stringify(plan)} />
        </span>
        <span class="kind">term lookups, ranked by BM25</span>
      </div>
      <div class="facts">
        <Fact label="candidates" value={plan.candidates} />
        <Fact label="examined" value={plan.examined} />
        <Fact label="returned" value={plan.returned} />
        <Fact label="filtered" value={plan.filtered} />
      </div>
      <ul class="clauses">
        {plan.clauses.map((c, i) => (
          <li key={i}>
            {c.negated ? '−' : ''}
            {c.clause}
            {c.fields.map((f) => (
              <div class="terms" key={f.field}>
                <span class="muted">
                  {f.field}: {num(f.docs)} docs
                </span>
                {f.terms.slice(0, 12).map((t) => (
                  <span key={t}>{t}</span>
                ))}
                {f.terms.length > 12 && <span>+{f.terms.length - 12}</span>}
              </div>
            ))}
          </li>
        ))}
      </ul>
    </>
  );
}

function Indexes({ coll, used }: { coll: CollectionInfo; used: QueryPlan['index'] | undefined }) {
  return (
    <ul class="ixlist">
      <li>
        <span>{coll.idField}</span>
        <span class="flag u">primary</span>
      </li>
      {coll.indexes.map((ix) => {
        const isUsed = used !== undefined && sameIndex(ix.fields, used);
        return (
          <li key={ix.fields.join(',')} class={isUsed ? 'used' : ''}>
            {isUsed && <Ring />}
            <span>{ix.fields.join(' + ')}</span>
            {ix.unique && <span class="flag u">unique</span>}
            {ix.origin === 'ref' && <span class="flag">ref</span>}
            {ix.fields.length > 1 && <span class="flag">composite</span>}
            {isUsed && <span class="used-note">used</span>}
          </li>
        );
      })}
      {coll.indexes.length === 0 && (
        <li class="none">No secondary index. Declare one with .index('field').</li>
      )}
    </ul>
  );
}

function queryText(query: TableQuery): string {
  const lines: string[] = [];
  if (query.search !== undefined) lines.push(`search  ${JSON.stringify(query.search)}`);
  lines.push(`filter  ${JSON.stringify(query.filter ?? {})}`);
  if (query.sort !== undefined && query.sort.length > 0)
    lines.push(`sort    ${JSON.stringify(query.sort)}`);
  lines.push(`page    limit ${String(query.limit)}, offset ${String(query.offset)}`);
  return lines.join('\n');
}

const DEFAULT_SPEC = (coll: CollectionInfo): string => {
  const group = coll.fields.find((f) => f.type === 'enum' || f.type === 'boolean');
  return JSON.stringify(
    group === undefined ? { count: true } : { groupBy: group.name, count: true },
  );
};

interface Props {
  source: StudioSource;
  coll: CollectionInfo;
  query: TableQuery;
  available: boolean;
  /** Bumped when the data changes, to re-run the explain. */
  version: number;
}

export function ExplainView({ source, coll, query, available, version }: Props): JSX.Element {
  const [result, setResult] = useState<ExplainResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [specText, setSpecText] = useState(() => DEFAULT_SPEC(coll));
  const [agg, setAgg] = useState<AggregateResult | null>(null);
  const [aggError, setAggError] = useState<string | null>(null);
  const key = JSON.stringify([coll.name, query]);

  useEffect(() => {
    setSpecText(DEFAULT_SPEC(coll));
    setAgg(null);
    setAggError(null);
  }, [coll]);

  useEffect(() => {
    if (!available) return;
    let live = true;
    source
      .explain(coll.name, query)
      .then((r) => {
        if (live) {
          setResult(r);
          setError(null);
        }
      })
      .catch((err: unknown) => {
        if (live) setError(describeError(err));
      });
    return () => {
      live = false;
    };
    // `key` stands for the query.
  }, [source, key, available, version]);

  if (!available) {
    return (
      <div class="view">
        <div class="side-note" style={{ margin: 0, maxWidth: '40rem' }}>
          <span class="hand">explain runs in the main process</span>
          This host does not give Studio its database handle, so plans are not available here. Use{' '}
          <code>nookdb studio &lt;db&gt; --schema &lt;module&gt;</code> on the closed file, or open
          the host with <code>openHost</code> from <code>@nookdb/electron/main</code>.
        </div>
      </div>
    );
  }

  const specCheck = parseAggregateSpec(specText, coll);
  const runAgg = (): void => {
    if (!specCheck.ok) return;
    setAggError(null);
    source
      .aggregate(coll.name, specCheck.filter)
      .then(setAgg)
      .catch((err: unknown) => setAggError(describeError(err)));
  };
  const aggColumns = agg === null ? [] : [...new Set(agg.rows.flatMap((r) => Object.keys(r)))];

  return (
    <div class="view">
      <div class="cols">
        <div>
          <div class="block">
            <Label n="01">the table's query</Label>
            <pre class="code">{queryText(query)}</pre>
          </div>
          <div class="block">
            <Label n="02">how it runs</Label>
            {error !== null && <div class="err">{error}</div>}
            {result?.kind === 'find' && (
              <>
                <FindVerdict plan={result.plan} coll={coll} query={query} />
                <div class="facts">
                  <Fact label="examined" value={result.plan.examined} />
                  <Fact label="returned" value={result.plan.returned} />
                  <Fact label="sorted by index" value={result.plan.sortedByIndex} />
                  <Fact label="residual filter" value={result.plan.residual} />
                </div>
              </>
            )}
            {result?.kind === 'search' && <SearchVerdict plan={result.plan} />}
          </div>
          <div class="block agg">
            <Label n="04">aggregate</Label>
            <textarea
              value={specText}
              spellcheck={false}
              aria-label="Aggregation spec"
              onInput={(e) => setSpecText((e.target as HTMLTextAreaElement).value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
                  e.preventDefault();
                  runAgg();
                }
              }}
            />
            <div class="row">
              <button class="btn" disabled={!specCheck.ok} onClick={runAgg}>
                Aggregate
              </button>
              <span class="muted">
                <kbd>Ctrl</kbd> <kbd>Enter</kbd>
              </span>
              {!specCheck.ok && <span class="hand">{specCheck.error}</span>}
            </div>
            {aggError !== null && <div class="err">{aggError}</div>}
            {agg !== null && (
              <>
                <div class="facts">
                  <Fact label="index" value={indexName(agg.plan.index) ?? 'none'} />
                  <Fact label="index only" value={agg.plan.indexOnly} />
                  <Fact label="examined" value={agg.plan.examined} />
                  <Fact label="groups" value={agg.plan.groups} />
                </div>
                <div class="mini">
                  <table>
                    <thead>
                      <tr>
                        {aggColumns.map((c) => (
                          <th key={c}>{c}</th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {agg.rows.map((r, i) => (
                        <tr key={i}>
                          {aggColumns.map((c) => (
                            <td key={c}>{preview(r[c], 40)}</td>
                          ))}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </>
            )}
          </div>
        </div>
        <div class="block">
          <Label n="03">indexes of {coll.name}</Label>
          <Indexes coll={coll} used={result?.kind === 'find' ? result.plan.index : undefined} />
          <p class="muted" style={{ fontSize: '0.84rem', marginTop: '14px' }}>
            Edit the filter or sort on the Documents tab; the plan follows the table.
          </p>
        </div>
      </div>
    </div>
  );
}
