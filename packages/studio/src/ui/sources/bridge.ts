import { connectNook } from '@nookdb/electron/renderer';
import { createStudioSource, type Explainer } from '../../source/create-source.js';
import { parseDescriptor } from '../../source/describe.js';
import { schemaFromDescriptor } from '../../source/descriptor-schema.js';
import { fromWireError, type WireError } from '../../source/errors.js';
import type { StudioSource } from '../../source/types.js';

/** What the Studio window's preload exposes. */
export interface StudioBridge {
  invoke(msg: unknown): Promise<unknown>;
}

interface WindowInfo {
  descriptor: string;
  title: string;
  write: boolean;
  explain: boolean;
}

type Reply = { ok: true; value: unknown } | { ok: false; error: WireError };

/**
 * The source of the in-app mode: the schema comes from the main process as
 * a descriptor (rebuilt into `s.*` builders), data flows through the app's
 * host with `connectNook`, and explain runs in the main process.
 */
export async function bridgeSource(bridge: StudioBridge): Promise<StudioSource> {
  const call = async <T>(msg: Record<string, unknown>): Promise<T> => {
    const reply = (await bridge.invoke(msg)) as Reply;
    if (!reply.ok) throw fromWireError(reply.error);
    return reply.value as T;
  };
  const info = await call<WindowInfo>({ op: 'info' });
  const schema = schemaFromDescriptor(parseDescriptor(info.descriptor));
  const remote = await connectNook({ schema });
  const explainer: Explainer = {
    explain: (collection, filter, options) => call({ op: 'explain', collection, filter, options }),
    explainSearch: (collection, query, options) =>
      call({ op: 'explainSearch', collection, query, options }),
    explainAggregate: (collection, spec) => call({ op: 'explainAggregate', collection, spec }),
  };
  const source = await createStudioSource(remote, {
    schema,
    mode: 'electron',
    title: info.title,
    write: info.write,
    ...(info.explain ? { explainer } : {}),
  });
  return {
    ...source,
    close(): void {
      source.close();
      remote.close();
    },
  };
}
