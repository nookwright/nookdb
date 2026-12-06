import type { JSX } from 'preact';
import type { CollectionInfo, FieldInfo } from '../../source/types.js';
import { Label } from './bits.js';

function typeText(f: FieldInfo): string {
  if (f.type === 'array') return `${f.items ?? '?'}[]`;
  if (f.type === 'enum') return (f.variants ?? []).map((v) => `'${v}'`).join(' | ');
  if (f.type === 'ref') return `ref → ${f.ref?.collection ?? '?'}`;
  return f.type;
}

function indexFlags(coll: CollectionInfo, field: string): { text: string; cls: string }[] {
  const out: { text: string; cls: string }[] = [];
  for (const ix of coll.indexes) {
    if (!ix.fields.includes(field)) continue;
    if (ix.fields.length === 1) out.push({ text: ix.unique ? 'unique' : 'indexed', cls: 'i' });
    else out.push({ text: `in ${ix.fields.join('+')}`, cls: '' });
  }
  return out;
}

interface Props {
  coll: CollectionInfo;
  all: CollectionInfo[];
  goTo: (collection: string) => void;
}

export function SchemaView({ coll, all, goTo }: Props): JSX.Element {
  const incoming = all.flatMap((c) =>
    c.fields
      .filter((f) => f.ref?.collection === coll.name)
      .map((f) => ({ coll: c.name, field: f.name, onDelete: f.ref!.onDelete })),
  );
  return (
    <div class="view">
      <div class="cols">
        <div class="block">
          <Label n="01">fields of {coll.name}</Label>
          <table class="fields">
            <thead>
              <tr>
                <th>field</th>
                <th>type</th>
                <th>flags</th>
                <th>rules</th>
              </tr>
            </thead>
            <tbody>
              {coll.fields.map((f) => (
                <tr key={f.name}>
                  <td class="name">{f.name}</td>
                  <td class="type">{typeText(f)}</td>
                  <td>
                    <div class="flags">
                      {f.type === 'id' && <span class="flag i">primary</span>}
                      {f.optional && <span class="flag">optional</span>}
                      {f.nullable && <span class="flag">nullable</span>}
                      {f.searchable && <span class="flag p">searchable</span>}
                      {f.timestamp !== undefined && <span class="flag p">{f.timestamp}</span>}
                      {indexFlags(coll, f.name).map((x) => (
                        <span key={x.text} class={`flag ${x.cls}`}>
                          {x.text}
                        </span>
                      ))}
                    </div>
                  </td>
                  <td>
                    {f.ref !== undefined ? (
                      <span class="ref">
                        as <b>{f.ref.as}</b> · on delete {f.ref.onDelete}
                      </span>
                    ) : f.timestamp !== undefined ? (
                      <span class="muted">filled by the database</span>
                    ) : f.type === 'id' ? (
                      <span class="muted">generated when omitted</span>
                    ) : (
                      <span class="muted">{f.constraints.join(' · ')}</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div>
          <div class="block">
            <Label n="02">indexes</Label>
            <ul class="ixlist">
              <li>
                <span>{coll.idField}</span>
                <span class="flag u">primary</span>
              </li>
              {coll.indexes.map((ix) => (
                <li key={ix.fields.join(',')}>
                  <span>{ix.fields.join(' + ')}</span>
                  {ix.unique && <span class="flag u">unique</span>}
                  {ix.origin === 'ref' && <span class="flag">ref, automatic</span>}
                </li>
              ))}
            </ul>
          </div>
          <div class="block">
            <Label n="03">referenced by</Label>
            {incoming.length === 0 ? (
              <p class="muted">No collection references {coll.name}.</p>
            ) : (
              <ul class="incoming">
                {incoming.map((r) => (
                  <li key={`${r.coll}.${r.field}`}>
                    <button onClick={() => goTo(r.coll)}>{r.coll}</button>.{r.field}{' '}
                    <span class="muted">· on delete {r.onDelete}</span>
                  </li>
                ))}
              </ul>
            )}
          </div>
          {(coll.timestamps !== null || coll.searchable.length > 0) && (
            <div class="block">
              <Label n="04">kept by the database</Label>
              <ul class="incoming">
                {typeof coll.timestamps?.createdAt === 'string' && (
                  <li>
                    {coll.timestamps?.createdAt} <span class="muted">· set on insert</span>
                  </li>
                )}
                {typeof coll.timestamps?.updatedAt === 'string' && (
                  <li>
                    {coll.timestamps?.updatedAt}{' '}
                    <span class="muted">· refreshed on every change</span>
                  </li>
                )}
                {coll.searchable.length > 0 && (
                  <li>
                    search index <span class="muted">· {coll.searchable.join(', ')}</span>
                  </li>
                )}
              </ul>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
