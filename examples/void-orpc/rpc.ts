import { os } from '@orpc/server';
import { RPCHandler } from '@orpc/server/fetch';
import { s } from 'nookdb/schema';

const note = s.collection({ id: s.id(), title: s.string().min(1) });
const router = {
  note: os
    .input(s.enum(['1']))
    .output(note)
    .handler(({ input }) => ({
      id: input,
      title: 'Pack the offline map',
    })),
};
export type Router = typeof router;

const handler = new RPCHandler(router);
export async function handle(request: Request) {
  const result = await handler.handle(request, { prefix: '/api' });
  return result.response ?? new Response('Not found', { status: 404 });
}
