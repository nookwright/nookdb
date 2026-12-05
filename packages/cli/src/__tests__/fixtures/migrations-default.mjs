// Same contract through a default export.
import { schema, migrations } from './migrations.mjs';

export default { schema, migrations: migrations.slice(0, 1) };
