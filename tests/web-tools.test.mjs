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

const sampleHtml = [
  '<div class="result results_links results_links_deep">',
  '<h2><a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Ffirst&amp;rut=abc">First &amp; useful result</a></h2>',
  '<a class="result__snippet">A useful search snippet for this page.</a>',
  '</div>',
  '<div class="result results_links results_links_deep">',
  '<h2><a class="result__a" href="https://second.example/page">Second result</a></h2>',
  '<a class="result__snippet">Another result summary.</a>',
  '</div>',
].join('\n');

test('registers exactly one internet-search tool without an API key', () => {
  const tools = createRegistry();
  assert.deepEqual([...tools.keys()], ['web_search']);
});

test('searches DuckDuckGo HTML and returns ranked source links/snippets', async () => {
  let requestedUrl;
  let requestedOptions;
  const tools = createRegistry({
    fetchImpl: async (url, options) => {
      requestedUrl = String(url);
      requestedOptions = options;
      return new Response(sampleHtml, { status: 200, headers: { 'content-type': 'text/html' } });
    },
  });

  const result = await tools.get('web_search').handler({ query: 'test query', count: 2 });
  assert.equal(requestedUrl, 'https://html.duckduckgo.com/html/');
  assert.equal(requestedOptions.method, 'POST');
  assert.equal(new URLSearchParams(requestedOptions.body).get('q'), 'test query');
  assert.match(requestedOptions.headers['User-Agent'], /Mozilla/);
  assert.match(result.content[0].text, /First & useful result/);
  assert.match(result.content[0].text, /https:\/\/example.com\/first/);
  assert.match(result.content[0].text, /A useful search snippet/);
  assert.match(result.content[0].text, /https:\/\/second.example\/page/);
});

test('reports DuckDuckGo bot challenges distinctly from empty results', async () => {
  const tools = createRegistry({
    fetchImpl: async () => new Response('<div id="anomaly-modal">Try again</div>', { status: 202 }),
  });
  const result = await tools.get('web_search').handler({ query: 'test', count: 3 });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /temporarily blocked/);
});

test('provider errors return a bounded tool error', async () => {
  const tools = createRegistry({
    fetchImpl: async () => new Response('upstream failure', { status: 503 }),
  });
  const result = await tools.get('web_search').handler({ query: 'test', count: 3 });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /HTTP 503/);
  assert.doesNotMatch(result.content[0].text, /upstream failure/);
});
