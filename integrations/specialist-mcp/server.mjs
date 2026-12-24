// One local, stateless MCP endpoint per installed profile. Tool selection
// belongs to the operator. No HTTP field can select another account or role.
import { createServer } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import Ajv from 'ajv';

const versions = ['2025-11-25', '2025-06-18', '2025-03-26'];
const MAX_REQUEST = 32 * 1024;
const MAX_RESULT = 160 * 1024;

export function createReader({ tools, key, audit }) {
  if (!Array.isArray(tools) || !tools.length || typeof key !== 'string' || !/^[!-~]{32,}$/.test(key)) {
    throw new Error('Configure one reader and a dedicated bearer.');
  }
  const expected = Buffer.from('Bearer ' + key);
  const ajv = new Ajv({ ownProperties: true });
  const entries = new Map();
  for (const { name, description, inputSchema, execute } of tools) {
    if (entries.has(name) || inputSchema.additionalProperties !== false || typeof execute !== 'function') {
      throw new Error('Invalid read tool definition');
    }
    const annotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true };
    entries.set(name, { definition: { name, description, inputSchema, annotations },
      validate: ajv.compile(inputSchema), execute });
  }

  async function handle(message) {
    const id = message?.id ?? null;
    const reply = result => ({ jsonrpc: '2.0', id, result });
    const error = (code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });
    if (message?.jsonrpc !== '2.0' || typeof message.method !== 'string' || Array.isArray(message)) {
      return error(-32600, 'Invalid Request');
    }
    if (id === null) return null;
    if (message.method === 'initialize') {
      const requested = message.params?.protocolVersion;
      return reply({ protocolVersion: versions.includes(requested) ? requested : '2025-06-18',
        capabilities: { tools: {} }, serverInfo: { name: 'agentx-specialist', version: '1.0.0' } });
    }
    if (message.method === 'ping') return reply({});
    if (message.method === 'tools/list') return reply({ tools: Array.from(entries.values(), e => e.definition) });
    if (message.method !== 'tools/call') return error(-32601, 'Method not found');
    const { name, arguments: args = {} } = message.params ?? {};
    const tool = entries.get(name);
    if (!tool || !tool.validate(args)) return error(-32602, 'Unknown read tool or invalid arguments.');
    let text, success = false;
    try {
      text = JSON.stringify(await tool.execute(args));
      if (!text || Buffer.byteLength(text) > MAX_RESULT) text = 'Read too large. Narrow the scope or use a smaller page.';
      else success = true;
    } catch {
      text = 'Read unavailable for this scope. Do not infer an empty result or claim success.';
    }
    audit?.({ tool: name, success });
    return reply({ content: [{ type: 'text', text }], isError: !success });
  }

  return createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const finish = (status, body) => {
      if (body) res.setHeader('Content-Type', 'application/json');
      res.writeHead(status).end(body ? JSON.stringify(body) : undefined);
    };
    if (req.url !== '/mcp') return finish(404);
    if (req.headers.origin) return finish(403);
    const bearer = Buffer.from(req.headers.authorization || '');
    if (bearer.length !== expected.length || !timingSafeEqual(bearer, expected)) return finish(401);
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST');
      return finish(405);
    }
    if (req.headers['content-type']?.split(';')[0].trim() !== 'application/json') return finish(415);
    const chunks = [];
    let length = 0;
    try {
      for await (const chunk of req) {
        length += chunk.length;
        if (length > MAX_REQUEST) return finish(413);
        chunks.push(chunk);
      }
      const response = await handle(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      finish(response ? 200 : 202, response);
    } catch {
      finish(400);
    }
  });
}
