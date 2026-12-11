# Flex

An autonomous coding agent for your terminal. `flex` launches a TUI; you tell
Pixel what you want; it reads, edits, and verifies your actual repository.

```bash
npm install -g flex-agent
export ANTHROPIC_API_KEY="sk-ant-..."
flex --doctor
flex
```

---

## Installation

### Prerequisites

- **Node.js ≥ 22** (`node -v`)
- **Linux (optional, recommended):** `bubblewrap` (`bwrap`) for kernel-namespace command sandboxing (`sudo apt-get install bubblewrap`). On macOS and Windows, Flex runs without OS sandboxing, reports `unsandboxed` in the status bar, and still enforces permission prompts and environment scrubbing.

### npm (recommended)

> Note: the unscoped npm package name `flex` is already taken by an unrelated CSS package. Flex is packaged as **`flex-agent`** and installs the **`flex`** command.

```bash
npm install -g flex-agent
```

### pnpm

```bash
pnpm add -g flex-agent
```

### GitHub Releases

Download the architecture-independent Node.js tarball (`flex-agent-<version>.tgz`) and `SHA256SUMS.txt` from [GitHub Releases](https://github.com/mylinuxmailbox-code/flex-agent/releases):

```bash
sha256sum -c SHA256SUMS.txt
npm install -g ./flex-agent-0.1.0.tgz
flex --version
```

### From source

```bash
git clone https://github.com/mylinuxmailbox-code/flex-agent.git
cd flex-agent
pnpm install --frozen-lockfile
pnpm build
npm install -g .
```

---

## Quick Start & Provider Configuration

Flex supports **Anthropic** (default) and any **OpenAI-compatible** `/v1/chat/completions` server (OpenAI, Ollama, vLLM, DeepSeek, OpenRouter).

### 1. Anthropic (default)

```bash
export ANTHROPIC_API_KEY="sk-ant-..."
flex --doctor
flex
```

### 2. Ollama (local, no API key required)

```bash
export OPENAI_BASE_URL="http://127.0.0.1:11434/v1"
export FLEX_OPENAI_MODEL="qwen2.5-coder"
flex --doctor
flex
```

### 3. vLLM (local / self-hosted)

```bash
flex --provider openai-compatible \
  --base-url "http://127.0.0.1:8000/v1" \
  --model "Qwen/Qwen2.5-Coder-32B-Instruct"
```

### 4. DeepSeek

```bash
export OPENAI_BASE_URL="https://api.deepseek.com/v1"
export DEEPSEEK_API_KEY="sk-..."
flex --model deepseek-chat
```

### 5. OpenRouter

```bash
export OPENAI_BASE_URL="https://openrouter.ai/api/v1"
export OPENROUTER_API_KEY="sk-or-..."
flex --provider openai-compatible --model "anthropic/claude-3.5-sonnet"
```

If credentials are missing on launch, Flex prints setup instructions and exits with status `1` instead of failing mid-session. Credentials are never printed by `--doctor` or logs.

---

## Feature Status

Every claim below distinguishes what is verified in automated tests from what is platform-dependent or planned:

| Area | Status | Notes |
|---|---|---|
| Ink 7 TUI — header, transcript, input, status bar, Pixel Buddy | **Implemented & verified** | Multiline editor, slash + `@file` completion, history |
| Agent loop — streaming, tool calls, parallel execution, stop reasons | **Implemented & tested** | 12 tests in `tests/agent-loop.test.ts` |
| Undo / redo (`/undo`, `/redo`) | **Implemented & tested** | Conflict-checked snapshots, atomic writes, multi-step stack (`tests/persistence-and-snapshots.test.ts`) |
| Subagent orchestration (11 roles, Ultracode/Maxcode) | **Implemented & tested** | Bounded continuation/wrap-up (`partial` status), bounded turn retries, concurrency cap, retained context (`tests/subagents.test.ts`) |
| Code intelligence (`find_symbol`) | **Implemented & tested** | Regex-based `definition`, `references`, and `outline` for TS/JS/Python/Go/Rust (`tests/code-intel.test.ts`) |
| Anthropic provider | **Implemented & mock-tested** | Live API tested via opt-in `tests/live-smoke.ts` with user key |
| OpenAI-compatible provider (OpenAI, Ollama, vLLM, DeepSeek, OpenRouter) | **Implemented & mock-tested** | Verified against local HTTP mock server (`tests/providers.test.ts`); live server requires user endpoint/key |
| 22 built-in tools (filesystem, search, `find_symbol`, shell, git, memory, plan, web) | **Implemented & tested** | All tools pass `ToolAuthorizer.authorize` |
| Risk classifier + permission engine | **Implemented & tested** | 30+ command rules, path rules, network rules, MCP/plugin authorization tests |
| Linux bubblewrap sandbox | **Platform-dependent (Linux)** | 11 tests in `tests/sandbox.test.ts` (5 namespace tests skipped on macOS/Windows) |
| Web search / fetch with SSRF guard | **Implemented & tested** | DNS resolution check, private/CGNAT/IPv4-mapped IPv6 blocking, per-hop redirect re-validation (`tests/web-tools.test.ts`) |
| Plugins + Claude Code plugin import | **Implemented & tested** | `tests/plugins.test.ts` |
| MCP stdio servers | **Implemented & tested** | Permission-gated tool adapter + workspace trust gate (`tests/mcp.test.ts`, `tests/security.test.ts`) |
| Config (5-layer hierarchy) & Session persistence/resume | **Implemented & tested** | `tests/security.test.ts`, `tests/cli-and-session.test.ts` |
| macOS / Windows OS-level sandboxing | **Planned / not implemented** | Reports `unsandboxed` honestly; permission prompts and env scrubbing remain active |
| Language Server (LSP) / Tree-sitter AST | **Planned / not implemented** | Currently uses `find_symbol`, `search_text`, `search_regex`, and `glob` |

---

## CLI Options

```bash
flex [OPTIONS]
```

| Flag | Description |
|---|---|
| `--model=<model>` | Model ID or alias (e.g. `claude-opus-5-5`, `sonnet`, `deepseek-chat`, `qwen2.5-coder`) |
| `--provider=<provider>` | Provider override: `anthropic` or `openai-compatible` |
| `--base-url=<url>` | Custom API base URL (e.g. `http://127.0.0.1:11434/v1`) |
| `--effort=<level>` | `low`, `medium`, `high`, `xhigh`, `pro`, `max`, `ultracode`, `maxcode` |
| `--cwd=<path>` | Working directory (defaults to current directory) |
| `--continue` | Resume the most recent saved session in this workspace |
| `--doctor` | Print resolved provider, model, config paths, sandbox status, and credential readiness, then exit |
| `--no-sandbox` | Disable OS sandbox isolation while **keeping permission prompts active** |
| `--full-control` | Disable **both** permission prompts and sandbox isolation (explicit opt-in; displays persistent warning) |
| `--debug` | Log model calls, tool calls, and permission decisions to stderr (with secret redaction) |
| `--version` / `--help` | Print version or usage |

---

## Slash Commands

Inside an interactive session:

- `/help` (`/?`) — show command reference
- `/model <spec>` — switch active model (and provider when needed)
- `/effort <level>` — change reasoning/orchestration effort
- `/undo` — revert the last file edit/create/delete recorded by Flex (refuses if the file was modified externally since)
- `/redo` — re-apply the last undone edit (refuses on conflict; cleared on new edits)
- `/auto` — toggle auto-approval mode
- `/permissions` — cycle permission mode
- `/sandbox` — show active sandbox backend and isolation details
- `/diff` — inspect workspace git diff
- `/review` — ask Flex to review session changes
- `/test` — run project tests
- `/compact` — context compaction status
- `/clear` — clear conversation
- `/exit` (`/quit`, `/q`) — exit cleanly and terminate background processes

---

## Effort Levels & Subagents

`low · medium · high · xhigh · pro · max · ultracode · maxcode`

`ultracode` and `maxcode` expose `spawn_subagent` with 11 scoped roles (`explorer`, `researcher`, `architect`, `implementer`, `reviewer`, etc.):

| Mode | Main | Subagents | Parallel cap |
|---|---|---|---|
| Ultracode | xHigh | High | 4 |
| Maxcode | Max | Pro | 6 |

- Subagents retain their full task and tool-result history across turns.
- When a subagent reaches its turn budget (default 24), Flex runs a bounded wrap-up turn with tools disabled and returns status `partial` with the progress report instead of looping indefinitely or discarding work.
- Transient model turn failures are retried up to a bounded limit; subagent tool calls go through the same `PermissionEngine` as the main agent.

---

## Configuration

Five layers, merged per key:

```
defaults → global (~/.flex/config.json) → project (.flex/config.json) → session (CLI flags) → explicit user request
```

Example `~/.flex/config.json`:

```json
{
  "model": "claude-opus-5-5",
  "effort": "high",
  "provider": {
    "id": "anthropic"
  },
  "permissions": {
    "mode": "ask",
    "autoThreshold": "low"
  },
  "sandbox": {
    "enabled": true,
    "network": "disabled"
  }
}
```

### MCP & Plugins

- **MCP servers:** place trusted stdio server configs in `~/.flex/mcp.json`. Workspace-local `.mcp.json` / `.flex/mcp.json` files are **skipped by default** so opening an untrusted repository cannot auto-execute arbitrary commands; set `FLEX_TRUST_PROJECT_MCP=1` to opt in for a trusted workspace.
- **Plugins:** drop Flex or Claude Code plugins into `~/.flex/plugins/` or `.flex/plugins/`. All MCP and plugin tools register into `ToolRegistry` and pass through `ToolAuthorizer.authorize`.

---

## Security Model & Known Limitations

Every tool call — built-in, plugin, MCP, or subagent — passes `ToolAuthorizer.authorize` before execution:

```
model → Tool.plan() → RiskClassifier → PermissionEngine → Sandbox → execute
```

### Actual protections
- **Path & symlink validation:** `resolvePath` resolves symlinks via `realpathSync.native` on the deepest existing ancestor and rejects paths escaping the workspace or entering protected credential directories.
- **Environment scrubbing:** secret-shaped variables (`*_API_KEY`, `*_TOKEN`, `*_SECRET`, `ANTHROPIC_*`, `OPENAI_*`, `AWS_*`, `GH_*`, etc.) are stripped from bubblewrap commands, unsandboxed commands (`extendEnv: false`), background processes, and MCP stdio servers.
- **Secret redaction:** logs and provider error messages redact `sk-*`, `gh*_*`, `AKIA*`, JWTs, private keys, and `Bearer`/`Basic`/`Token` headers.
- **SSRF protection (`web_fetch`):** blocks private/loopback/link-local/CGNAT/metadata IPs (including IPv4-mapped IPv6), resolves DNS before connecting, and re-validates every redirect hop manually.
- **Untrusted repository hardening:** `.flex/config.json` in a workspace cannot set `permissions.mode` to `auto`/`full-control`, raise `autoThreshold` above `low`, disable the sandbox, or set `sandbox.network` to `allowed`. Workspace `.mcp.json` is disabled unless `FLEX_TRUST_PROJECT_MCP=1` is set.
- **Explicit full-control:** `--full-control` prints a startup warning and persistent indicator; `--no-sandbox` disables only OS isolation and keeps permission prompts active.

### Known limitations (read carefully)
- **No security guarantee:** Flex executes code and commands on your behalf; defense-in-depth reduces risk but cannot eliminate it.
- **OS sandboxing is Linux-only (`bwrap`):** on macOS and Windows, commands run with your user's filesystem permissions (still gated by permission prompts and scrubbed env).
- **DNS rebinding:** `safeFetch` resolves DNS before `fetch()`, so a hostile DNS server could theoretically rebind between check and connect.
- **Undo scope:** `/undo` and `/redo` track edits made by Flex's filesystem tools (`edit_file`, `write_file`, `delete_file`); arbitrary shell commands run via `run_command` are not journaled.
- **Command classifier:** risk classification uses pattern rules and declared tool signals; obfuscated shell scripts can still hide intent, which is why shell execution prompts in `ask` mode.

---

## Troubleshooting

- **`flex: command not found` after global install:** ensure your npm/pnpm global bin directory (`npm prefix -g`/bin) is on `PATH`.
- **Missing credentials on launch:** run `flex --doctor` to see which provider is active and which environment variable is expected.
- **Workspace MCP servers not loading:** move trusted server definitions to `~/.flex/mcp.json` or run with `FLEX_TRUST_PROJECT_MCP=1`.
- **Linux sandbox tests skipped or unavailable:** install `bubblewrap` and verify unprivileged user namespaces are permitted on your kernel.

---

## Development & Testing

```bash
pnpm install --frozen-lockfile
pnpm typecheck
pnpm lint
pnpm test
pnpm build
pnpm pack
```

Live end-to-end smoke test (requires `ANTHROPIC_API_KEY`, not run in `pnpm test`):

```bash
pnpm exec tsx tests/live-smoke.ts
```

Built with TypeScript 5.9 (strict, `noUncheckedIndexedAccess`), Ink 7, React 19, Node ≥ 22.

---

## License

Licensed under the [Apache License, Version 2.0](LICENSE).
