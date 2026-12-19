import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createActionServer } from './action-server.mjs';
import { createMailActions } from './mail-actions.mjs';
import { createFinanceActions } from './finance-actions.mjs';

const { SPECIALIST_ROLE: role, SPECIALIST_MAIL_CONFIG: path, SPECIALIST_CORE_URL: baseUrl,
  RUNTIME_DIRECTORY: dir } = process.env;
if (!dir?.startsWith('/') || dir.includes(':')) throw new Error('Use one private runtime directory');
process.umask(0o077);
let tools;
if (role === 'secretary' && path && !baseUrl) {
  tools = createMailActions({ config: JSON.parse(await readFile(path, 'utf8')) });
} else if (role === 'comptable' && baseUrl && !path) {
  tools = createFinanceActions({ baseUrl });
} else throw new Error('Configure exactly one action role');
createActionServer({ tools, audit: row => console.log(JSON.stringify(row)) })
  .listen(join(dir, 'actions.sock'));
