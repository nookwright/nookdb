import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import { createNookMcpServer, type NookMcpServerOptions } from './server.js';

/** The id of a JSON-RPC request (a message with a method and an id). */
function requestId(message: JSONRPCMessage): string | number | undefined {
  return 'method' in message && 'id' in message ? message.id : undefined;
}

/** The id of a JSON-RPC response or error (a message with an id and no method). */
function responseId(message: JSONRPCMessage): string | number | undefined {
  if ('method' in message || !('id' in message)) return undefined;
  const id: unknown = message.id;
  return typeof id === 'string' || typeof id === 'number' ? id : undefined;
}

/** Options of {@link runStdioServer}. */
export interface StdioServerOptions extends NookMcpServerOptions {
  /** Where requests arrive. Default `process.stdin`. */
  stdin?: NodeJS.ReadableStream & { on(event: string, listener: () => void): unknown };
  /** Where responses go. Default `process.stdout`. Nothing else may write to it. */
  stdout?: NodeJS.WritableStream;
}

/**
 * Serves the database over stdio, the transport local MCP clients use when
 * they start a server as a child process. Resolves once the client
 * disconnects (stdin ends) or the process receives SIGINT / SIGTERM, after
 * releasing the database file.
 *
 * @throws the errors of {@link createNookMcpServer}, before anything is
 *   read from stdin.
 */
export async function runStdioServer(options: StdioServerOptions): Promise<void> {
  const { stdin = process.stdin, stdout = process.stdout, ...serverOptions } = options;
  const handle = await createNookMcpServer(serverOptions);
  const transport = new StdioServerTransport(
    stdin as typeof process.stdin,
    stdout as typeof process.stdout,
  );

  await new Promise<void>((resolve, reject) => {
    let finished = false;
    let inputEnded = false;
    // Requests received but not answered yet: when stdin ends, the server
    // still answers them before closing.
    const pending = new Set<string | number>();
    const finish = (): void => {
      if (finished) return;
      finished = true;
      process.off('SIGINT', finish);
      process.off('SIGTERM', finish);
      handle.close().then(resolve, reject);
    };
    const endOfInput = (): void => {
      inputEnded = true;
      if (pending.size === 0) finish();
    };
    stdin.on('end', endOfInput);
    stdin.on('close', endOfInput);
    process.on('SIGINT', finish);
    process.on('SIGTERM', finish);
    handle.server
      .connect(transport)
      .then(() => {
        const chained = transport.onclose;
        transport.onclose = () => {
          chained?.();
          finish();
        };
        const onmessage = transport.onmessage;
        transport.onmessage = (message: JSONRPCMessage) => {
          const id = requestId(message);
          if (id !== undefined) pending.add(id);
          onmessage?.(message);
        };
        const send = transport.send.bind(transport);
        transport.send = async (message: JSONRPCMessage) => {
          await send(message);
          const id = responseId(message);
          if (id !== undefined) {
            pending.delete(id);
            if (inputEnded && pending.size === 0) finish();
          }
        };
      })
      .catch((err: unknown) => {
        finished = true;
        process.off('SIGINT', finish);
        process.off('SIGTERM', finish);
        handle
          .close()
          .then(() => reject(err instanceof Error ? err : new Error(String(err))), reject);
      });
  });
}
