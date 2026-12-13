import * as z from 'zod/v4';
import { listMemoriesForModel, saveMemoryForModel } from './memory-store.mjs';

const categories = z.enum(['general', 'project', 'progress']);

export function registerMemoryTools(server) {
  server.registerTool('recall', {
    description: 'Retrieve relevant saved information from the memory file currently selected by the user in the Memory Dashboard. At the beginning of every new chat, recall once before answering: omit query for a short profile/overview, then use a concise topic query when a specific project or topic becomes relevant. The active file is user-selected; never assume other profiles are active.',
    inputSchema: z.object({
      query: z.string().trim().max(200).optional(),
      category: categories.optional(),
      limit: z.number().int().min(1).max(12).default(8),
    }),
  }, async ({ query, category, limit }) => {
    try {
      const { active, memories } = listMemoriesForModel(query, category, limit);
      if (!memories.length) {
        return { content: [{ type: 'text', text: `Active memory file: ${active.fileName}. No matching memories were found.` }] };
      }
      const entries = [];
      let outputChars = 0;
      let omitted = 0;
      for (const memory of memories) {
        const origin = memory.source === 'automatic' ? 'auto-saved' : 'user-saved';
        const entry = `[${memory.category}${memory.scope ? ` | ${memory.scope}` : ''} | ${origin}] ${memory.title} (ID ${memory.id})\n${memory.content}`;
        const extra = entry.length + (entries.length ? 2 : 0);
        if (outputChars + extra > 6_500) { omitted += 1; continue; }
        entries.push(entry);
        outputChars += extra;
      }
      const output = entries.join('\n\n');
      const note = omitted ? `\n\n${omitted} additional entr${omitted === 1 ? 'y was' : 'ies were'} omitted to keep the response within 6,500 characters. Narrow the query to retrieve them.` : '';
      return { content: [{ type: 'text', text: `Active memory file: ${active.fileName}\nRetrieved ${entries.length} memor${entries.length === 1 ? 'y' : 'ies'}.${note}\n\n${output}` }] };
    } catch (error) {
      return { isError: true, content: [{ type: 'text', text: `Memory recall failed: ${error.message}` }] };
    }
  });

  server.registerTool('remember', {
    description: 'Save durable information to the memory file currently selected by the user. This same remember tool supports both explicit saves and automatic memory capture; do not create separate entries for repeated facts. Proactively use capture_mode="automatic" when the user directly states a durable preference, communication style, stable non-sensitive context, long-term goal, project decision or constraint, or meaningful progress that will matter in future chats, even when they did not say "remember this". Summarize the useful fact in the user’s own terms, reuse the same category/scope/title identity to update it, and save only genuinely useful context. Do not automatically save sensitive personal information, health/financial/legal/sexual/religious/political details, credentials, secrets, precise identifiers or addresses, speculation, private information about other people, full transcripts, hidden reasoning, or temporary details. When uncertain whether something should persist, ask before saving. Use capture_mode="explicit" for a user-requested save. Keep the memory concise and useful across chat windows.',
    inputSchema: z.object({
      category: categories,
      scope: z.string().trim().max(120).optional().default(''),
      title: z.string().trim().min(1).max(120),
      content: z.string().trim().min(1).max(6_000),
      capture_mode: z.enum(['explicit', 'automatic']).default('explicit'),
    }),
  }, async (input) => {
    try {
      const saved = saveMemoryForModel({
        ...input,
        source: input.capture_mode === 'automatic' ? 'automatic' : 'manual',
      });
      const action = saved.saved === 'created' ? 'saved' : 'updated';
      const prefix = saved.source === 'automatic' ? 'Automatically' : 'Explicitly';
      return { content: [{ type: 'text', text: `${prefix} ${action} memory ${saved.id} in ${saved.fileName}: ${input.title}.` }] };
    } catch (error) {
      return { isError: true, content: [{ type: 'text', text: `Memory save failed: ${error.message}` }] };
    }
  });
}
