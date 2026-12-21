import { defineHandler } from 'void';
import { handle } from '../../rpc.js';

export const POST = defineHandler((c) => handle(c.req.raw));
