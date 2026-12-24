// Reuse the bounded Atelier contract on one supervisor-owned Unix socket.
// No listening TCP port, general gateway credential, or caller-selected worker.
import { createServer } from 'node:http';
import { isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';
import { registerStudioRoute } from '../openclaw/imagex/studio.mjs';

export function studioServer(workerCommand, options) {
  if (!isAbsolute(workerCommand || '')) throw new Error('Expected an absolute worker path');
  let route;
  registerStudioRoute({ pluginConfig: { workerCommand }, registerHttpRoute(r) { route = r; } }, options);
  return createServer({ requestTimeout: 30000 }, (req, res) => {
    if (req.url !== route.path || req.headers.origin) return res.writeHead(404).end();
    route.handler(req, res).catch(() => res.destroy());
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.env.LISTEN_PID !== String(process.pid) || process.env.LISTEN_FDS !== '1') {
    throw new Error('One systemd socket is required');
  }
  delete process.env.LISTEN_FDS;
  delete process.env.LISTEN_PID;
  studioServer(process.argv[2]).listen({ fd: 3 });
}
