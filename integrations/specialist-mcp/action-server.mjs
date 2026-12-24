// One private Unix socket per role, mounted only in its interactive runtime.
// The trusted adapter, never a model tool, answers the review on this connection.
import { createServer } from 'node:net';
import Ajv from 'ajv';

export function createActionServer({ tools, audit }) {
  const ajv = new Ajv({ ownProperties: true, strict: true });
  const handlers = new Map();
  for (const { name, description, inputSchema, execute } of tools) {
    if (!name || handlers.has(name) || inputSchema.additionalProperties !== false ||
        typeof execute !== 'function') throw new Error('Invalid action');
    handlers.set(name, { schema: { name, description, parameters: inputSchema },
      validate: ajv.compile(inputSchema), execute });
  }
  const schemas = Array.from(handlers.values(), tool => tool.schema);
  return createServer(socket => {
    let buffer = '', pending;
    socket.setTimeout(330000, () => socket.destroy());
    socket.setEncoding('utf8');
    socket.on('error', () => socket.destroy());
    function finish(body) {
      socket.removeAllListeners('data');
      socket.end(JSON.stringify(body) + '\n');
    }
    socket.on('data', chunk => {
      buffer += chunk;
      if (buffer.length > 32768) return socket.destroy();
      if (!buffer.includes('\n')) return;
      if (buffer.indexOf('\n') !== buffer.length - 1) return socket.destroy();
      let request;
      try { request = JSON.parse(buffer); } catch { return socket.destroy(); }
      buffer = '';
      if (!pending) {
        if (request === 'list') return finish({ schemas });
        const tool = handlers.get(request?.name);
        if (!tool || !tool.validate(request.args)) return finish({ error: 'Invalid action or arguments.' });
        pending = { name: request.name, args: request.args };
        socket.write(JSON.stringify({ review: pending }) + '\n');
        return;
      }
      socket.removeAllListeners('data');
      if (request !== 'accept') return socket.end();
      // Consume the single approval before starting any asynchronous work.
      const { name, args } = pending;
      Promise.resolve().then(() => handlers.get(name).execute(args)).then(result => {
        audit?.({ name, success: true });
        finish({ result });
      }, () => {
        audit?.({ name, success: false });
        finish({ error: 'Outcome unverified. Check the source before any further action.' });
      });
    });
  });
}
