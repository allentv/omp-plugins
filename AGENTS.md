# AGENTS.md — omp-plugins

Community extensions (plugins) for [OMP (Oh My Pi)](https://github.com/can1357/oh-my-pi).
Guidance for agents and humans maintaining this repo.

## Layout

```
omp-plugins/
├── package.json                     # repo metadata only — no scripts, no test runner
├── .omp-plugin/marketplace.json     # marketplace index (pluginRoot: "plugins")
├── README.md                        # install instructions + plugin table
└── plugins/<name>/
    ├── package.json                 # MUST have "omp": { "extensions": ["./index.ts"] }
    ├── index.ts                     # default-exported factory: (pi: ExtensionAPI) => void
    └── README.md                    # what it does, config, limitations
```

## Adding or changing a plugin

1. `plugins/<name>/package.json` — name it `omp-<name>`, bump `version` on every behavioral change
   (precedent: job-monitor 0.1.1), keep `omp.extensions` pointing at the entry file.
2. `.omp-plugin/marketplace.json` — add/refresh the entry (`source: "./<name>"`).
3. Root `README.md` — add/refresh the one-line table row.
4. Ship a `README.md` inside the plugin documenting usage **and limitations** — limitations that
   affect safety must be stated, not implied.

## Extension authoring rules (from OMP contracts)

Authoritative docs: `omp://extensions.md`, `omp://approval-mode.md`, `omp://settings.md`,
`omp://skills/authoring-extensions.md` (read them via the agent's `read` tool; they are not in this repo).

- Type-only imports from `@oh-my-pi/pi-coding-agent`; runtime import allowed only from
  `@oh-my-pi/pi-coding-agent/config/registry` (settings handles via `lookup(id)`).
- Never call runtime actions (`sendMessage`, `setActiveTools`, …) during factory load — register only.
  State that must survive belongs in `pi.appendEntry(<type>, {...})` and is replayed on session events.
- Keep per-session state in the factory closure; the factory is re-run per session/subagent.
- `tool_call` handlers that throw **block the call** (fail-closed) — never let a policy handler throw
  for ordinary control flow; use explicit `{ block: true, reason }`.
- Use `ctx.setInterval`/`ctx.setTimeout`, never raw timers (raw throws kill the whole session).
- Guard `ctx.agent.kind === "sub"` for session-level behavior; task subagents run headless with yolo
  and their own (fresh, mode-off) closures.
- Settings runtime overrides (`handle.override(pi.pi.settings, v)`) are **process-wide**, replace
  arrays wholesale, and outrank every config layer: read effective values with `handle.get` first,
  merge conservatively (operator `deny`/`prompt` entries first — first match wins), flip relaxation
  settings last, and clear on every exit path (`off`, `session_before_switch`, `session_shutdown`).
- Style (harness-enforced): static string-keyed membership tables are `Record<K, true>`, not `Set`;
  no inline functions whose body is one expression unless they have ≥3 call sites or a durable name.

## Verification (there is no test suite)

Run the extension, don't just typecheck — there is no local tsconfig; types are erased at load.

```bash
# Load smoke test (must print the answer, no "Failed to load extension")
cd plugins/<name> && omp -p "Reply with exactly: OK" --extension ./index.ts

# Watch extension diagnostics (debug logging is always on)
grep -rh "<your-marker>:" ~/.omp/logs/ | tail

# Interactive surface: drive the TUI in tmux (script(1) stdin does NOT reach the composer)
tmux new-session -d -s t "omp --extension ./index.ts"
tmux send-keys -t t "/your-cmd …" Enter
tmux capture-pane -t t -p | tail
tmux kill-session -t t
```

Keep runs cheap: single prompts, no full suites. Confirm the working tree after any model-driven
test run (`git status`) before committing.

## dynamic-harness specifics

This plugin deliberately relaxes OMP approval guardrails; treat its safety invariants as tests:

- **Fail directions are the contract**: deciding to relax → fail-safe to `host` profile (no
  overrides); approval answering → fail-closed to the user (strict enum, provenance required,
  `resolveToolApproval` result must be checked); representation gate → fail-toward review
  (`needsReview = approved.length > 0`; an LLM verdict must never suppress the gate).
- L2 approval answering must stay gated on `profile === "contained"` **and** prompt provenance
  (the prompt must name a command recorded as an escape `attempt` this turn). Widening this
  silently defeats operator-configured `always-ask` policies — see `local://handoff-dynamic-harness.md`.
- Scope gate must realpath targets (symlink-aware) and parse every write-tool payload shape
  (`@@:open`, `[PATH#TAG]`, `*** Add File:`, `MV`/`REM`, `scheme://`, `archive:entry` selectors).
- After changing it, re-run the verification matrix: load test, `OMP_HARNESS=1` contained-profile
  synthesis (check `synthesized profile=contained` marker in logs), and one out-of-root block case.
- Known limitations live in its README and must stay accurate when behavior changes: bash is
  pattern+judge gated (not OS-contained), L2 judges with the session model (self-judging — a native
  judge role is not reachable from the extension API), overrides are process-wide (cleared on switch),
  rule snapshots don't reload live, `lsp`/`manage_skill`/`memory_edit` writes are ungated.

## Commits

Small logical groups (plugin code / registration / fixes), imperative subject, repo convention
`type(scope): …` or plain `chore: …`. Push only after verification passes.