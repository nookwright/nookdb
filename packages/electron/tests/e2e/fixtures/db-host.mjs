/**
 * Host module for openUtilityHost: imported by the database utility
 * process, which opens the database with this schema and authorizer.
 */
import { allowCollections } from '../../../dist/main/index.js';

export { schema } from './todo-schema.mjs';

export const authorizer = allowCollections(['todos']);
