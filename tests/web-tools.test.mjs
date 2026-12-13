import test from 'node:test';
import assert from 'node:assert/strict';

import { registerWebTools } from '../web-tools.mjs';

function createRegistry(options = {}) {
  const tools = new Map();
  const server = {
    registerTool(name, definition, handler) {
      tools.set(name, { definition, handler });
    },
  };
  registerWebTools(server, options);
  return tools;
}

test('exposes no remote search tool until Tavily is configured', () => {
  const tools = createRegistry({ tavilyApiKey: '' });
  assert.deepEqual([...tools.keys()], []);
});

test('registers exactly one general internet-search tool', () => {
  const tools = createRegistry({ tavilyApiKey: 'test-key' });
  assert.deepEqual([...tools.keys()], ['web_search']);
});

test('web search sends a basic Tavily request and returns source links/snippets', async () => {
  let requestedUrl;
  let requestedOptions;
  const tools = createRegistry({
    tavilyApiKey: 'test-key',
    fetchImpl: async (url, options) => {
      requestedUrl = String(url);
      requestedOptions = options;
      return new Response(JSON.stringify({
        results: [{
          title: 'A result',
          url: 'https://example.com/article',
          content: 'A useful search snippet.',
          score: 0.92,
        }],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    },
  });

  const result = await tools.get('web_search').handler({ query: 'test query', count: 3 });
  const requestBody = JSON.parse(requestedOptions.body);
  assert.equal(requestedUrl, 'https://api.tavily.com/search');
  assert.equal(requestedOptions.headers.Authorization, 'Bearer test-key');
  assert.equal(requestBody.query, 'test query');
  assert.equal(requestBody.search_depth, 'basic');
  assert.equal(requestBody.max_results, 3);
  assert.equal(requestBody.include_answer, false);
  assert.match(result.content[0].text, /A result/);
  assert.match(result.content[0].text, /https:\/\/example\.com\/article/);
  assert.match(result.content[0].text, /A useful search snippet/);
});

test('rejects unsafe result URLs', async () => {
  const tools = createRegistry({
    tavilyApiKey: 'test-key',
    fetchImpl: async () => new Response(JSON.stringify({
      results: [{ title: 'Bad result', url: 'javascript:alert(1)', content: 'ignored' }],
    }), { status: 200, headers: { 'content-type': 'application/json' } }),
  });
  const result = await tools.get('web_search').handler({ query: 'test', count: 2 });
  assert.match(result.content[0].text, /no usable links/i);
  assert.doesNotMatch(result.content[0].text, /javascript:/);
});

test('provider errors return a bounded tool error', async () => {
  const tools = createRegistry({
    tavilyApiKey: 'test-key',
    fetchImpl: async () => new Response('upstream failure', { status: 503 }),
  });
  const result = await tools.get('web_search').handler({ query: 'test', count: 3 });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /HTTP 503/);
  assert.doesNotMatch(result.content[0].text, /upstream failure/);
});
