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
    description: 'Save durable information to the memory file currently selected by the user. This same remember tool supports both explicit saves and automatic memory capture; do not create another tool or one entry per conversation. At the end of each user turn, assess whether the user directly shared a new durable preference, communication style, stable non-sensitive context, long-term goal, project decision or constraint, or meaningful progress that will help in a later chat. When it qualifies, proactively call remember during the same turn with capture_mode="automatic" even when the user did not say "remember this". For the user profile, maintain a small set of reusable entries with category="general" and scope="user-profile": "Communication preferences", "Stable context", and "Long-term goals and interests". Update the matching entry with a concise consolidated summary rather than creating a new title for each fact. Store project-specific decisions and progress under category="project" or "progress" with scope set to the exact project name. Preserve corrections and the latest confirmed state; do not overwrite a conflicting memory based on inference. Do not automatically save sensitive personal information, health/financial/legal/sexual/religious/political details, credentials, secrets, precise identifiers or addresses, speculation, private information about other people, full transcripts, hidden reasoning, or temporary details. When uncertain whether something should persist, ask before saving. Use capture_mode="explicit" for user-requested saves. Keep memories concise, reviewable, and useful across chat windows.',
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
