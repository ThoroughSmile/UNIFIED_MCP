import * as z from 'zod/v4';

const WIKIPEDIA_API = 'https://en.wikipedia.org/w/api.php';
const BRAVE_API = 'https://api.search.brave.com/res/v1/web/search';

function textResult(text) {
  return { content: [{ type: 'text', text }] };
}

function errorResult(message) {
  return { isError: true, content: [{ type: 'text', text: message }] };
}

async function fetchJson(fetchImpl, url, options = {}) {
  const response = await fetchImpl(url, {
    ...options,
    signal: AbortSignal.timeout(12_000),
    headers: {
      'User-Agent': 'UNIFIED-PROJECT-MCP/1.0 (web search tool)',
      ...(options.headers || {}),
    },
  });
  if (!response.ok) {
    throw new Error(`Search provider returned HTTP ${response.status}.`);
  }
  return response.json();
}

export function registerWebTools(server, options = {}) {
  const fetchImpl = options.fetchImpl || fetch;
  const braveApiKey = String(options.braveApiKey ?? process.env.BRAVE_SEARCH_API_KEY ?? '').trim();

  server.registerTool('wikipedia_random_article', {
    description: 'Retrieve a random English Wikipedia article and its URL. Use this when the user asks for a random Wikipedia link or random article. Does not require an API key.',
    inputSchema: z.object({}),
  }, async () => {
    try {
      const url = new URL(WIKIPEDIA_API);
      url.search = new URLSearchParams({
        action: 'query',
        list: 'random',
        rnnamespace: '0',
        rnlimit: '1',
        format: 'json',
      }).toString();
      const payload = await fetchJson(fetchImpl, url);
      const article = payload?.query?.random?.[0];
      if (!article?.title || !article?.id) return errorResult('Wikipedia did not return a random article.');
      const articleUrl = `https://en.wikipedia.org/?curid=${encodeURIComponent(article.id)}`;
      return textResult(`Random Wikipedia article: ${article.title}\n${articleUrl}`);
    } catch (error) {
      return errorResult(`Wikipedia random-article lookup failed: ${error.message}`);
    }
  });

  server.registerTool('wikipedia_search', {
    description: 'Search English Wikipedia for articles matching a topic. Use for Wikipedia-specific questions and to find relevant Wikipedia pages. Does not require an API key.',
    inputSchema: z.object({
      query: z.string().trim().min(1).max(300),
      count: z.number().int().min(1).max(8).default(5),
    }),
  }, async ({ query, count }) => {
    try {
      const url = new URL(WIKIPEDIA_API);
      url.search = new URLSearchParams({
        action: 'query',
        list: 'search',
        srsearch: query,
        srlimit: String(count),
        srnamespace: '0',
        format: 'json',
      }).toString();
      const payload = await fetchJson(fetchImpl, url);
      const results = payload?.query?.search;
      if (!Array.isArray(results) || !results.length) return textResult(`No English Wikipedia articles matched: ${query}`);
      const lines = results.map((item, index) => {
        const title = String(item.title || 'Untitled').replace(/\s+/g, ' ').trim();
        const snippet = String(item.snippet || '').replace(/<[^>]*>/g, '').replace(/&quot;/g, '"').replace(/&#039;/g, "'").replace(/&amp;/g, '&').trim();
        const pageUrl = `https://en.wikipedia.org/?curid=${encodeURIComponent(item.pageid)}`;
        return `${index + 1}. ${title}\n   ${pageUrl}${snippet ? `\n   ${snippet}` : ''}`;
      });
      return textResult(`Wikipedia results for "${query}":\n\n${lines.join('\n\n')}`);
    } catch (error) {
      return errorResult(`Wikipedia search failed: ${error.message}`);
    }
  });

  server.registerTool('web_search', {
    description: 'Search the wider public web for current pages, facts, documentation, news, or sources. Returns ranked titles, URLs, and snippets. Requires BRAVE_SEARCH_API_KEY to be configured on the MCP host. For Wikipedia-only searches use wikipedia_search instead.',
    inputSchema: z.object({
      query: z.string().trim().min(1).max(300),
      count: z.number().int().min(1).max(8).default(5),
      freshness: z.enum(['pd', 'pw', 'pm', 'py']).optional(),
    }),
  }, async ({ query, count, freshness }) => {
    if (!braveApiKey) {
      return errorResult('General web search is not configured. Add BRAVE_SEARCH_API_KEY to the MCP host environment. Wikipedia search tools are available without a key.');
    }
    try {
      const url = new URL(BRAVE_API);
      url.searchParams.set('q', query);
      url.searchParams.set('count', String(count));
      if (freshness) url.searchParams.set('freshness', freshness);
      const payload = await fetchJson(fetchImpl, url, {
        headers: { 'X-Subscription-Token': braveApiKey, Accept: 'application/json' },
      });
      const results = payload?.web?.results;
      if (!Array.isArray(results) || !results.length) return textResult(`No web results found for: ${query}`);
      const lines = results.slice(0, count).map((item, index) => {
        const title = String(item.title || 'Untitled').replace(/\s+/g, ' ').trim();
        const snippet = String(item.description || '').replace(/\s+/g, ' ').trim();
        const pageUrl = String(item.url || '');
        return `${index + 1}. ${title}\n   ${pageUrl}${snippet ? `\n   ${snippet}` : ''}`;
      });
      return textResult(`Web search results for "${query}":\n\n${lines.join('\n\n')}`);
    } catch (error) {
      return errorResult(`Web search failed: ${error.message}`);
    }
  });
}
