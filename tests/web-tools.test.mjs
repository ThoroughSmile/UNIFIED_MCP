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

const samplePayload = {
  results: [
    {
      title: 'First useful result',
      url: 'https://example.com/first',
      content: 'A useful search snippet for this page.',
      engines: ['brave', 'startpage'],
    },
    {
      title: 'Second result',
      url: 'https://second.example/page',
      content: 'Another result summary.',
      engines: ['duckduckgo'],
    },
    {
      title: 'Duplicate result',
      url: 'https://example.com/first',
      content: 'Duplicate URL should be removed.',
      engines: ['brave'],
    },
    {
      title: 'Unsafe result',
      url: 'javascript:alert(1)',
      content: 'Unsafe protocols are discarded.',
      engines: ['unknown'],
    },
  ],
  unresponsive_engines: [['google', 'timeout'], ['bing', 'rate limit']],
};

test('registers exactly one internet-search tool without an API key', () => {
  const tools = createRegistry();
  assert.deepEqual([...tools.keys()], ['web_search']);
});

test('queries the private SearXNG JSON API and returns ranked source links', async () => {
  let requestedUrl;
  let requestedOptions;
  const tools = createRegistry({
    searchBaseUrl: 'http://100.64.0.12:8888',
    fetchImpl: async (url, options) => {
      requestedUrl = new URL(String(url));
      requestedOptions = options;
      return new Response(JSON.stringify(samplePayload), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  });

  const result = await tools.get('web_search').handler({ query: 'test query', count: 2 });
  assert.equal(requestedUrl.origin, 'http://100.64.0.12:8888');
  assert.equal(requestedUrl.pathname, '/search');
  assert.equal(requestedUrl.searchParams.get('q'), 'test query');
  assert.equal(requestedUrl.searchParams.get('format'), 'json');
  assert.equal(requestedUrl.searchParams.get('language'), 'en-US');
  assert.equal(requestedOptions.method, 'GET');
  assert.equal(requestedOptions.headers.Accept, 'application/json');
  assert.match(result.content[0].text, /First useful result/);
  assert.match(result.content[0].text, /https:\/\/example.com\/first/);
  assert.match(result.content[0].text, /A useful search snippet/);
  assert.match(result.content[0].text, /Sources: brave, startpage/);
  assert.match(result.content[0].text, /https:\/\/second.example\/page/);
  assert.match(result.content[0].text, /google, bing/);
  assert.doesNotMatch(result.content[0].text, /javascript:/);
  assert.doesNotMatch(result.content[0].text, /Duplicate result/);
});

test('rejects public search endpoints before making a network request', async () => {
  let called = false;
  const tools = createRegistry({
    searchBaseUrl: 'http://example.com:8888',
    fetchImpl: async () => {
      called = true;
      return new Response('{}');
    },
  });
  const result = await tools.get('web_search').handler({ query: 'test', count: 3 });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /localhost or the VM Tailscale IPv4/);
  assert.equal(called, false);
});

test('reports disabled JSON output clearly', async () => {
  const tools = createRegistry({
    searchBaseUrl: 'http://100.64.0.12:8888',
    fetchImpl: async () => new Response('Forbidden', { status: 403 }),
  });
  const result = await tools.get('web_search').handler({ query: 'test', count: 3 });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /HTTP 403/);
  assert.match(result.content[0].text, /json is enabled/);
});

test('reports empty results and unavailable upstream engines', async () => {
  const tools = createRegistry({
    searchBaseUrl: 'http://100.64.0.12:8888',
    fetchImpl: async () => new Response(JSON.stringify({
      results: [],
      unresponsive_engines: [['brave', 'timeout']],
    })),
  });
  const result = await tools.get('web_search').handler({ query: 'test', count: 3 });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /no usable search results/);
  assert.match(result.content[0].text, /brave/);
});

test('reports HTTP errors without exposing upstream response bodies', async () => {
  const tools = createRegistry({
    searchBaseUrl: 'http://100.64.0.12:8888',
    fetchImpl: async () => new Response('sensitive upstream detail', { status: 503 }),
  });
  const result = await tools.get('web_search').handler({ query: 'test', count: 3 });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /HTTP 503/);
  assert.doesNotMatch(result.content[0].text, /sensitive upstream detail/);
});

test('reports network timeouts clearly', async () => {
  const tools = createRegistry({
    searchBaseUrl: 'http://100.64.0.12:8888',
    fetchImpl: async () => {
      const error = new Error('timed out');
      error.name = 'TimeoutError';
      throw error;
    },
  });
  const result = await tools.get('web_search').handler({ query: 'test', count: 3 });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /SearXNG search timed out/);
});
