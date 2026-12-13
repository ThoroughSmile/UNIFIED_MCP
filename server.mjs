import { McpServer } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { initializeMemoryHome } from './memory-store.mjs';
import { registerMemoryTools } from './memory.mjs';
import { registerWorkspaceTools } from './workspace.mjs';
import { loadProjectEnv } from './env.mjs';
import { registerWebTools } from './web-tools.mjs';

loadProjectEnv();

const PROJECT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.resolve(process.env.UNIFIED_MCP_DATA_DIR || path.join(PROJECT_DIR, 'data'));

await initializeMemoryHome();

const server = new McpServer({ name: 'unified-local-ai', version: '1.0.0' });
registerMemoryTools(server);
registerWebTools(server);
await registerWorkspaceTools(server, {
  dataDir: DATA_DIR,
  defaultWorkspaceRoot: process.env.WORKSPACE_ROOT || PROJECT_DIR,
});

process.stderr.write('Unified Local AI MCP ready. Tools: read, search, edit, recall, remember, web_search.\n');
process.stderr.write('Runtime data: ' + DATA_DIR + '\n');
void serveStdio(() => server);
