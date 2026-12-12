# dynamic-harness

Dynamic task harness for OMP: synthesize a task-specific profile at turn start instead of running every task against the full tool surface and per-call approval prompts. Guardrails relax only for small, self-contained, workspace-scoped tasks; the single user-blocking moment is the end-of-turn representation gate.

## Pipeline

```mermaid
flowchart LR
    A["/harness goal"] --> B["before_agent_start<br/>L0 rules classifier"]
    B -->|"confident"| C{Profile}
    B -->|"uncertain"| L2B["L2 LLM-judge<br/>escalation"]
    L2B --> C
    C -->|contained| D["Scoped profile:<br/>tool subset + approval overrides<br/>+ contract allows + L1 rule"]
    C -->|host| E["Normal guardrails<br/>no overrides"]
    D --> F["tool_call<br/>lexical scope gate"]
    F --> G["toolInterceptor<br/>L1 System One judge<br/>(pattern prefilter)"]
    G -->|violation| H["blocked + steered"]
    G -->|clean| I["escape prompt<br/>L2 answers or asks user"]
    D --> J["agent_end<br/>representation gate"]
    I --> J
    J --> K["session_stop<br/>one bounded block (TUI)"]
```

## Decision layers

| Layer | Mechanism | Cost | Fires when |
|---|---|---|---|
| L0 | in-process rules (path prefix check, glob `bash.patterns`, escape regex) | 0 tokens | every call |
| L1 | `toolInterceptor` question rule → native `judge` role (System One, e.g. `typesafe/jev`), pattern-prefiltered | 1 batched judge call | only pre-filtered suspicious commands |
| L2 | `ctx.runEphemeralTurn` LLM-as-judge on the session model | one small side turn | synthesis escalation, approval escalation, gate vetting |

The question rubrics are frozen before any data is seen (jevify-style). Layer availability degrades toward safety: no L2 → synthesis stays `host` (no relaxation) and approval prompts stay with the user; no `bash.patterns` handle → no `contained` profile at all.

## What the contained profile changes

- **Tool surface**: deactivates host-bound tools (`browser`, `eval`, `web_search`, `task`, `ask`, `computer`, `mcp__*`) via `setActiveTools`; restored on `/harness off`.
- **Approvals**: runtime override of `tools.approvalMode` to `yolo`, restored on exit (in-memory layer only, never persisted).
- **Contract allow rules**: repo-detected verification commands (`cargo test*`, `bun run lint*`, `mise run test*`, `pytest*`, …) allowed at the `write` tier so the check loop runs prompt-free.
- **Escape prompts**: `curl`/`ssh`/`sudo`/`git push`/`docker run` … stay `prompt`-tier rules — those are still enforced under `yolo`.
- **Scope gate**: `write`/`edit` targets lexically outside the git root are blocked at `tool_call` with a steering reason.

## What never relaxes

- `tools.restrictedFolders` requires explicit approval regardless of mode; the extension does not touch it.
- Operator `bash.patterns`/`toolInterceptor.rules` entries are read via `get()` and kept first — first-match-wins means operator intent always wins ties.
- Critical-command prompts (`rm -rf /`, fork bombs, …) are never auto-answered by the extension.
- Host-side signals in the task text (deploy, publish, secrets, …) short-circuit to `host` with no escalation.
- No git root → no relaxation.

 ## Usage

 TUI:

```text
/harness fix the failing lint check in the parser   # enter; goal auto-submitted as the prompt
/harness                                           # toggle off; tools + approvals restored
/harness off
```

 Headless (print/JSON input bypasses slash-command auto-submit, so arm via env):

```sh
OMP_HARNESS=1 omp -p "fix a typo in the README"    # goal comes from the prompt
OMP_HARNESS="goal text" omp -p                     # optional explicit goal
```

While active, `harness_status` reports the profile, scope roots, contract, and recorded boundary events.

At end of turn, if any boundary effect was approved during the turn, the gate emits one `HARNESS GATE` summary (all blocked/approved events + L2 verdict). In the TUI it can hold the settle once (`session_stop` block, bounded at 3 attempts, never in headless) until you reply — accept, or `reject` to steer a revert.

## Requirements

- L1 needs a native `judge` role (`modelRoles.judge`, e.g. `typesafe/jev-1.14.0`); without it the interceptor's `question` rules fail open per OMP semantics and the escape prompts still enforce.
- L2 uses the session model through `ctx.runEphemeralTurn`; hosts without it degrade as described above.

## Limitations

- Scope containment for `write`/`edit` is a lexical prefix check; symlink escapes inside the roots are not resolved — the L1 question rule judges command-level escapes instead.
 - Classification heuristics are deliberately conservative; tune `HOST_RE` / `CONTAINED_RE` in `index.ts` to your task vocabulary.
 - `/harness <goal>` auto-submits the goal only in the TUI; headless runs must arm with `OMP_HARNESS` (print-mode input never drains a queued message).
 - The `tool_approval_requested` → L2 answer path and the `session_stop` review block are exercised only when a boundary call passes L1; both degrade to "leave it to the user / never block headless" when unverified.