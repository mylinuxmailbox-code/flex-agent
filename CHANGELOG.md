# Changelog

All notable changes to Flex are documented in this file.

## [0.1.0] - 2026-12-11

### Added
- Apache-2.0 license (`LICENSE`) and npm package distribution metadata (`flex-agent` publishing the `flex` CLI binary).
- Safe `/undo` and `/redo` with conflict detection (refuses to overwrite post-edit user changes), atomic writes, and multi-step undo/redo history.
- Bounded subagent continuation and retry handling (`partial` status wrap-up turn with tools disabled, retained full conversation history across turns, configurable turn/continuation/retry limits).
- `find_symbol` code intelligence tool supporting `definition`, `references`, and `outline` modes across TypeScript, JavaScript, Python, Go, and Rust.
- CLI flags `--doctor`, `--provider`, and `--base-url`, dynamic version reporting, actionable first-run missing-credentials guidance, and graceful `SIGINT`/`SIGTERM` cleanup of background processes and MCP servers.
- GitHub Actions CI (`.github/workflows/ci.yml`) and Release (`.github/workflows/release.yml`) workflows with tarball packaging, SHA-256 checksums, GitHub Releases, and npm provenance publishing.

### Security
- Hardened SSRF guard (`safeFetch`) with DNS resolution checks, IPv4-mapped IPv6/CGNAT blocking, and per-hop redirect re-validation.
- Added `realpathSync.native` symlink containment checks in `resolvePath` so workspace symlinks cannot escape to host files.
- Scrubbed secret-shaped environment variables across all subprocess execution paths (bubblewrap, unsandboxed backend with `extendEnv: false`, background commands, and MCP stdio servers) and added `Bearer`/`Basic`/`Token` redaction in logs and provider errors.
- Prevented untrusted repository `.flex/config.json` files from weakening permissions or sandbox settings, and gated workspace `.mcp.json`/`.flex/mcp.json` behind explicit opt-in (`FLEX_TRUST_PROJECT_MCP=1`).
- Separated `--no-sandbox` from `--full-control` so disabling the sandbox no longer disables permission prompts.

### Fixed
- Fixed compiled `dist/tui/render.js` `.jsx` import that crashed installed CLI launches with `ERR_MODULE_NOT_FOUND`.
- Fixed subagent runner dropping the original task and prior tool results on follow-up turns.
- Fixed `AnthropicProvider.available()` ignoring constructor-supplied API keys.
- Removed 8 unused runtime dependencies.
