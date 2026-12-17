import { readFile } from 'node:fs/promises';
import { createReader } from './server.mjs';
import { createFinanceTools } from './finance.mjs';
import { createMailTools } from './mail.mjs';

const { SPECIALIST_ROLE: role, SPECIALIST_MCP_KEY: key, SPECIALIST_PORT: port } = process.env;
delete process.env.SPECIALIST_MCP_KEY;
if (!Number.isInteger(Number(port)) || Number(port) <= 0 || Number(port) > 65535) throw new Error('Invalid port.');
let tools;
if (role === 'comptable') {
  tools = createFinanceTools({ baseUrl: process.env.SPECIALIST_CORE_URL });
} else if (role === 'secretary') {
  const config = JSON.parse(await readFile(process.env.SPECIALIST_MAIL_CONFIG, 'utf8'));
  if (!config?.account || !config.gogPath || !config.keyringPasswordFile || !config.evidenceRoot) {
    throw new Error('Configure the mail account and an independent evidence directory.');
  }
  tools = createMailTools({ config });
} else throw new Error('Choose one supported role.');
createReader({ key, tools, audit: record => console.log(JSON.stringify(record)) }).listen(Number(port), '127.0.0.1');
