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

test('registers Wikipedia tools without a provider key', () => {
  const tools = createRegistry();
  assert.deepEqual([...tools.keys()], [
    'wikipedia_random_article',
    'wikipedia_search',
  ]);
});

test('registers general web search when a Brave key is configured', () => {
  const tools = createRegistry({ braveApiKey: 'test-key' });
  assert.deepEqual([...tools.keys()], [
    'wikipedia_random_article',
    'wikipedia_search',
    'web_search',
  ]);
});

test('random Wikipedia article returns a usable page link', async () => {
  const tools = createRegistry({
    fetchImpl: async () => new Response(JSON.stringify({
      query: { random: [{ id: 42, title: 'Example article' }] },
    }), { status: 200, headers: { 'content-type': 'application/json' } }),
  });
  const result = await tools.get('wikipedia_random_article').handler({});
  assert.match(result.content[0].text, /Example article/);
  assert.match(result.content[0].text, /https:\/\/en\.wikipedia\.org\/\?curid=42/);
});

test('Wikipedia search returns article titles and links', async () => {
  const tools = createRegistry({
    fetchImpl: async () => new Response(JSON.stringify({
      query: { search: [{ pageid: 7, title: 'Test page', snippet: 'A <b>test</b> snippet' }] },
    }), { status: 200, headers: { 'content-type': 'application/json' } }),
  });
  const result = await tools.get('wikipedia_search').handler({ query: 'test', count: 5 });
  assert.match(result.content[0].text, /Test page/);
  assert.match(result.content[0].text, /A test snippet/);
  assert.match(result.content[0].text, /curid=7/);
});

test('general web search is not exposed until a Brave key is configured', () => {
  const tools = createRegistry({ braveApiKey: '' });
  assert.equal(tools.has('web_search'), false);
});

test('Brave web search returns ranked links and snippets', async () => {
  let requestedUrl;
  let requestedToken;
  const tools = createRegistry({
    braveApiKey: 'test-key',
    fetchImpl: async (url, options) => {
      requestedUrl = String(url);
      requestedToken = options.headers['X-Subscription-Token'];
      return new Response(JSON.stringify({
        web: { results: [{ title: 'A result', url: 'https://example.com', description: 'A snippet' }] },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    },
  });
  const result = await tools.get('web_search').handler({ query: 'test query', count: 3, freshness: 'pw' });
  assert.equal(requestedToken, 'test-key');
  assert.match(requestedUrl, /q=test\+query/);
  assert.match(requestedUrl, /freshness=pw/);
  assert.match(result.content[0].text, /https:\/\/example\.com/);
  assert.match(result.content[0].text, /A snippet/);
});

test('provider errors are converted to safe tool errors', async () => {
  const tools = createRegistry({
    fetchImpl: async () => new Response('upstream failure', { status: 503 }),
  });
  const result = await tools.get('wikipedia_random_article').handler({});
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /HTTP 503/);
});
