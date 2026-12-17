# UNIFIED PROJECT — MCP v1.0.0

One local MCP server combining Workspace file access and persistent Memory. It exposes the same five model-facing tools:

| Tool | Purpose |
|---|---|
| `read` | List folders and read selected line ranges from text files. |
| `search` | Search file names and text contents within the allowed workspace. |
| `edit` | Create, overwrite, replace, move, rename, and delete files when Operator Mode is enabled. |
| `recall` | Retrieve relevant entries from the memory profile selected by the user. |
| `remember` | Create or update durable entries in the selected memory profile. |

Workspace and Memory remain separate modules inside one MCP process. The Memory browser dashboard is a separate local service. Existing Personal, Projects, and Reference profiles are renamed to Save File 1, 2, and 3 on first start without discarding their stored entries.

## Requirements

- Windows 10/11 or a recent Linux distribution.
- Node.js 22.16 or newer within the 22.x line, or Node.js 24.21 or newer within the 24.x line.
- LM Studio or another MCP-compatible client for model tool access.

Node 22.16 is required for the built-in `node:sqlite` module. The supported Node release lines are declared in `package.json` and tested by GitHub Actions on Windows and Linux.

## Install

1. Extract the repository to a permanent local folder.
2. Open a terminal in that folder.
3. Install the declared dependencies:

   ```sh
   npm ci
   ```

   The committed `package-lock.json` pins the dependency tree for reproducible installs. Use `npm install` only when intentionally changing dependencies or regenerating the lockfile.

4. The first start creates the local `data/` directory and its settings files. The first run creates three empty memory profiles: **Save File 1**, **Save File 2**, and **Save File 3**. **Save File 1** is selected by default.
5. In MCP Manager, open the Unified MCP server and select the folder the model should be allowed to access. Restricted and Safe modes are the defaults. The standalone Windows workspace helper remains available as a fallback.

The generated `data/` folder contains machine-specific settings and memory databases. It is intentionally excluded from Git.

## Connect to LM Studio

Add the following entry to LM Studio's MCP configuration. Replace the example paths with the actual folder where you extracted the repository and the workspace folder you chose:

```json
{
  "mcpServers": {
    "unified-local-ai": {
      "command": "node",
      "args": ["C:\\Path\\To\\Unified-Local-AI-MCP\\server.mjs"],
      "env": {
        "UNIFIED_MCP_DATA_DIR": "C:\\Path\\To\\Unified-Local-AI-MCP\\data",
        "WORKSPACE_ROOT": "C:\\Path\\To\\Your-Workspace"
      }
    }
  }
}
```

If `mcp.json` already contains other servers, add only the `unified-local-ai` entry inside its existing `mcpServers` object. Do not replace the entire file. Restart or refresh the MCP connection in LM Studio. Diagnostic messages are written to stderr; stdout is reserved for MCP communication.

The `WORKSPACE_ROOT` environment value is a first-run fallback. The active restricted folder is stored in `data/workspace-settings.json` and can be changed with the Windows settings helper.

## Memory Dashboard

On Windows, run `tools/Start-Memory-Dashboard.cmd`. On any supported platform, run:

```sh
npm run dashboard
```

Open `http://127.0.0.1:8765` in a browser. The dashboard lets you select the active memory profile, create/edit/delete entries, and copy selected entries between profiles. The MCP's `recall` and `remember` tools always use the profile currently selected in the dashboard. At the start of each new chat, the model should call `recall` for an overview, then retrieve topic-specific memories when needed.

`remember` is also the automatic memory-capture mechanism; no additional MCP tool is added. At the end of each user turn, the model should assess whether new durable preferences, stable non-sensitive context, long-term goals, project decisions or constraints, or meaningful progress should persist, and call the existing `remember` tool with `capture_mode: "automatic"` when appropriate. The general user profile is consolidated into a small set of reusable entries under the `user-profile` scope (Communication preferences, Stable context, and Long-term goals and interests); overview recall prioritizes these entries so they appear at the start of a new chat. Project decisions and progress remain under a scope named for the project. Reusing the same category, scope, and title updates an existing entry instead of creating duplicates. The tool records whether an entry was automatically captured or manually saved, and the dashboard makes that origin visible. Users can review, correct, or delete all entries in the dashboard.

Automatic capture is model-initiated, not passive transcript recording: an MCP server does not independently receive the entire conversation. The connected model must support and choose to call the `remember` tool. Auto-capture should be conservative: do not store sensitive personal details, credentials, secrets, precise identifiers or addresses, speculation, private information about others, hidden reasoning, or temporary conversation details. Use `capture_mode: "explicit"` for user-requested saves; this is the default.

## Workspace settings

On Windows, open `tools/Open-Workspace-Control.cmd` to configure:

- **Access scope:** Restricted to one folder, or unrestricted.
- **Permission mode:** Safe (read/search only) or Operator (enables `edit`).
- **Maximum lines per read:** 100–2,000; default 100.
- **Maximum characters per read:** 4,000–120,000; default 8,000. This value is stored in `data/workspace-settings.json`.

A plain `read` uses a compact 100-line / 8,000-character default even when an older settings file contains larger legacy limits. Explicit line ranges may use the larger configured limits.

The running MCP watches the settings file and reloads valid changes automatically. It rejects symlinked/non-regular settings directories and files, and files larger than 64 KB. Restricted mode and Safe Mode are the first-run defaults.

These permission settings apply only to Workspace file access: Safe Mode disables the file-editing tool, while Operator Mode enables it. The separate Memory tools are unaffected; `remember` remains available and writes to the selected memory profile in either mode.

## Efficiency and reliability

### Workspace

- File reads build a byte-offset line index once per unchanged file. Later ranges jump directly to their starting position instead of rescanning from line 1.
- Cached indexes are invalidated after edits and when file metadata changes. The cache is bounded by file count and total indexed lines.
- Files larger than 32 MB skip the full-file line-index scan and stream the requested range; files exceeding the line-count index threshold also use streaming reads.
- Character limits never silently cut a line in half. Complete lines are returned, and the next line is reported for continuation. If a single line is too long, the tool reports that explicitly.
- For a large file or a single section, `read` accepts a `query` and optional `context_lines` (0–10, default 3). It returns up to six matching excerpts, merges nearby matches, and caps the whole focused response at 8,000 characters. This avoids loading hundreds of unrelated lines just to locate one function or setting.
- Preferred model workflow: use `search` to locate a file/section across a workspace, then `read` with `query` for focused excerpts or with explicit `start_line` / `end_line` for a known range. Do not read an entire large source file merely to locate a single symbol.
- Search streams eligible text files rather than loading each file into memory. Searches can target a folder or one specific file; explicitly targeted files are streamed even when they exceed the recursive-search 1 MB content limit. Exact-phrase matches remain supported, and multi-word queries also match lines containing all query terms in any order. Matching lines are returned with nearby context, and result or scan limits are reported.
- Repeated identical reads/searches are detected within a short time window and receive a concise loop-protection response.
- Both Windows (`\`) and POSIX (`/`) separators are recognized when interpreting relative move/rename destinations.

### Memory

- Memory databases use SQLite WAL mode and a busy timeout so the dashboard and MCP can use profiles more reliably at the same time.
- An FTS5 full-text index and SQLite triggers keep the search index synchronized with creates, updates, deletes, and copies.
- `recall` uses FTS5 prefix-token matching, prioritizes entries containing all query terms, and fills remaining slots with relevant partial matches. The compatibility path uses weighted title/scope/content ranking. Overview recalls prioritize the consolidated `user-profile` entries so durable context is surfaced first. It retrieves only the requested number of entries rather than loading and ranking the full database when FTS5 is available.
- Memory entries track whether they were manually saved or automatically captured by the model; existing databases are upgraded in place with existing entries marked manual.
- If FTS5 is unavailable in a particular SQLite build, recall falls back to compatibility search.
- Memory output is capped between complete entries rather than cutting a saved entry in half.

The Memory Dashboard validates the exact loopback Host and port and checks browser Origin ports on write requests. Mutating dashboard requests also require a per-process session token. The Unified MCP data directory, memory home, `memory-settings.json`, MemoryFiles directory, individual memory profile databases, and SQLite WAL/SHM/journal sidecars reject symbolic links or non-regular paths, so profile and settings access cannot transparently be redirected through those locations. `memory-settings.json` is also limited to 64 KB. On POSIX systems, these dedicated memory directories use mode `0700`, while settings and profile database files use mode `0600`; Windows relies on inherited current-account ACLs.

## Runtime data and GitHub

All machine-specific settings and databases live under `data/`:

- `data/workspace-settings.json`
- `data/memory/MemoryFiles/*.sqlite`
- `data/memory/memory-settings.json`

The `.gitignore` excludes runtime data, SQLite databases, dependencies, logs, temporary files and secrets. Commit source code and the safe examples in `config-examples/`, not the contents of `data/`.


## Discord internet-search MCP endpoint

The local stdio server remains available to desktop clients. The Discord bot connects to a separate Streamable HTTP endpoint on the Windows PC over Tailscale.

- Only one remote tool is exposed: web_search.
- Search is provided by a private SearXNG instance running on the Ubuntu VM. It aggregates multiple upstream engines and returns structured JSON; no paid API key or provider account is required.
- SearXNG listens only on the VM's Tailscale IPv4 address, port 8888. The installer does not publish a public listener or add a router port-forward.
- The Windows PC's MCP bridge remains on its Tailscale IPv4 address, port 8766, at /mcp. It accepts Tailscale clients only.
- The remote MCP endpoint exposes no Workspace file operations or Memory tools to Discord users.

### One-time SearXNG installation on the VM

Copy the deploy/searxng folder to the Ubuntu VM, then run this once from the repository folder:

```sh
sudo bash deploy/searxng/install.sh
```

The installer detects the VM's Tailscale IPv4 address, installs Docker and Compose packages if needed, generates a private SearXNG secret, starts the container, and verifies that the JSON search API responds. It prints the value to use for UNIFIED_MCP_SEARXNG_URL.

### Configure the Windows PC MCP bridge

In the UNIFIED_MCP repository on the Windows PC, copy .env.example to .env and replace the example VM address with the Tailscale IPv4 printed by the installer:

```text
UNIFIED_MCP_SEARXNG_URL=http://VM-TAILSCALE-IP:8888
```

The .env file is excluded from Git. The MCP entry points load it automatically. Restart the Discord MCP bridge with tools/Start-Discord-MCP.cmd.

SearXNG's JSON format is enabled explicitly in deploy/searxng/settings.yml. The search tool filters invalid URLs, removes duplicates, bounds returned content, and reports upstream engines that did not respond. SearXNG reduces dependence on one search provider, but individual upstream engines can still throttle, challenge, or become unavailable.
 
## Tests

Run:

```sh
npm test
```

The suite covers Windows-safe dashboard path construction, isolated memory profiles, SQLite create/update/copy/search, automatic-memory provenance and ranking, dashboard API protection, file indexing, UTF-8/CRLF handling, complete-line character limits, cache invalidation, direct-file and large-file search, order-independent multi-term workspace search, live workspace-root changes, path separators, and repeated-request protection.

GitHub Actions runs the tests on Windows and Linux for the supported Node release lines. A live handshake with each MCP client should still be verified during installation on the target computer.
