import { createServer } from 'node:http';
import { isIP } from 'node:net';
import { McpServer, createMcpHandler } from '@modelcontextprotocol/server';
import { loadProjectEnv } from './env.mjs';
import { registerWebTools } from './web-tools.mjs';

loadProjectEnv();

const HOST = process.env.UNIFIED_MCP_HTTP_HOST || '100.117.10.43';
const PORT = Number(process.env.UNIFIED_MCP_HTTP_PORT || 8766);
const MAX_BODY_BYTES = 1024 * 1024;
const EXPECTED_HOST = HOST + ':' + PORT;

function isTailscaleIPv4(value) {
  if (isIP(value) !== 4) return false;
  const [first, second] = value.split('.').map(Number);
  return first === 100 && second >= 64 && second <= 127;
}

if (!isTailscaleIPv4(HOST)) {
  throw new Error('UNIFIED_MCP_HTTP_HOST must be the PC Tailscale IPv4 address (100.64.0.0/10).');
}
if (!Number.isInteger(PORT) || PORT < 1024 || PORT > 65535) {
  throw new Error('UNIFIED_MCP_HTTP_PORT must be between 1024 and 65535.');
}

function readBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let tooLarge = false;
    request.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        tooLarge = true;
        chunks.length = 0;
      } else if (!tooLarge) {
        chunks.push(chunk);
      }
    });
    request.on('end', () => {
      if (tooLarge) reject(new Error('Request body exceeds the 1 MB limit.'));
      else resolve(Buffer.concat(chunks));
    });
    request.on('error', reject);
  });
}

const handler = createMcpHandler(() => {
  const server = new McpServer({ name: 'unified-project-web-search', version: '1.0.0' });
  registerWebTools(server);
  return server;
}, { responseMode: 'json', legacy: 'stateless' });

const httpServer = createServer(async (request, response) => {
  if (request.method !== 'POST' || request.url !== '/mcp') {
    response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    response.end('Not found');
    return;
  }
  if (request.headers.host !== EXPECTED_HOST) {
    response.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' });
    response.end('Invalid host');
    return;
  }

  const remoteAddress = String(request.socket.remoteAddress || '').replace(/^::ffff:/, '');
  if (!isTailscaleIPv4(remoteAddress)) {
    response.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
    response.end('Tailscale connections only');
    return;
  }
  if (!String(request.headers['content-type'] || '').toLowerCase().startsWith('application/json')) {
    response.writeHead(415, { 'content-type': 'text/plain; charset=utf-8' });
    response.end('JSON requests only');
    return;
  }

  try {
    const body = await readBody(request);
    const headers = new Headers();
    for (const [name, value] of Object.entries(request.headers)) {
      if (typeof value === 'string') headers.set(name, value);
      else if (Array.isArray(value)) headers.set(name, value.join(', '));
    }
    const webRequest = new Request('http://' + EXPECTED_HOST + request.url, {
      method: 'POST',
      headers,
      body,
    });
    const result = await handler.fetch(webRequest);
    const responseHeaders = Object.fromEntries(result.headers.entries());
    response.writeHead(result.status, responseHeaders);
    response.end(Buffer.from(await result.arrayBuffer()));
  } catch (error) {
    const status = error.message.includes('1 MB limit') ? 413 : 500;
    response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
    response.end(JSON.stringify({ error: 'MCP request failed.' }));
    process.stderr.write('MCP HTTP request failed: ' + error.message + '\n');
  }
});

httpServer.maxConnections = 4;
httpServer.listen(PORT, HOST, () => {
  process.stdout.write('Unified MCP web-search endpoint listening at http://' + HOST + ':' + PORT + '/mcp\n');
});

async function shutdown() {
  httpServer.close();
  await handler.close();
}
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
