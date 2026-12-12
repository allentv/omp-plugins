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
    D --> F["tool_call<br/>scope gate (realpath, payload parsing)"]
    F --> G["toolInterceptor<br/>L1 System One judge<br/>(pattern prefilter)"]
    G -->|violation| H["blocked + steered"]
    G -->|clean| I["escape prompt<br/>L2 answers (provenance-gated) or asks user"]
    D --> J["agent_end<br/>representation gate"]
    I --> J
    J --> K["session_stop<br/>one bounded block (TUI)"]
```

## Decision layers

| Layer | Mechanism | Cost | Fires when |
|---|---|---|---|
| L0 | in-process rules (symlink-resolved path gate, payload target parsing, glob `bash.patterns`, escape regex) | 0 tokens | every call |
| L1 | `toolInterceptor` question rule → native `judge` role (System One, e.g. `typesafe/jev`), pattern-prefiltered | 1 batched judge call | pre-filtered suspicious commands (escape vocabulary, absolute-path egress, redirections to `/` or `~`, `$()`, interpreter `-c`) |
| L2 | `ctx.runEphemeralTurn` LLM-as-judge on the session model | one small side turn | synthesis escalation, escape-prompt answering, gate vetting |

The question rubrics are frozen before any data is seen (jevify-style) and wrap untrusted call text in explicit markers. Layer availability degrades toward safety: no L2 → synthesis stays `host` (no relaxation) and approval prompts stay with the user; no `bash.patterns` handle → no `contained` profile at all; a failed profile apply reverts to `host`.

## What the contained profile changes

- **Tool surface**: deactivates host-bound tools (`browser`, `eval`, `web_search`, `task`, `ask`, `computer`, `github`, `gitlab`, `mcp__*`) via `setActiveTools`; restored on `/harness off`.
- **Approvals**: runtime override of `tools.approvalMode` to `yolo`, applied *after* every protective rule, restored on exit and dropped when the session is switched away.
- **Contract allow rules**: repo-detected verification commands (`cargo test*`, `bun run lint*`, `mise run test*`, `pytest*`, …) allowed at the `write` tier so the check loop runs prompt-free.
- **Escape prompts**: `curl`/`ssh`/`sudo`/`git push`/`docker run` … stay `prompt`-tier rules — enforced even under `yolo`; operator `deny`/`prompt` rules are hoisted ahead of everything else so first-match precedence keeps them absolute.
- **Scope gate**: write-capable calls (`write`, `edit`, `apply_patch`, `ast_edit`) resolve every target — direct path fields *and* payload headers (`@@:open`, `[PATH#TAG]`, `*** Add File:`, `MV`/`REM`, `rename`, `scheme://`, archive/db selectors) — through symlinks and block anything outside the git root.

## What never relaxes

- `tools.restrictedFolders` requires explicit approval regardless of mode; the extension does not touch it.
- Operator `deny`/`prompt` rules are partitioned to the front of the merged `bash.patterns` list — first-match-wins keeps operator intent winning ties regardless of where the entries came from.
- Prompts are only ever auto-answered when **all** of these hold: `contained` profile, the call is answerable, no provider safety checks, not a critical-command prompt, and the prompt text names a command this harness recorded as an escape attempt this turn. User-policy prompts (`always-ask`, `tools.approval.<tool>: prompt`) are never answered. `resolveToolApproval` is called with `"once"` only, and the audit records an extension answer only when the resolution returned `true`.
- Host-side signals in the task text (deploy, publish, secrets, …) short-circuit to `host` with no escalation; an L2 `contained` verdict cannot override that veto.
- No valid git root (directory or `gitfile:` marker) → no relaxation.

## Usage

TUI:

```text
/harness fix the failing lint check in the parser   # enter; goal auto-submitted as the prompt
/harness                                           # toggle off; tools + approvals restored
/harness off
```

Headless (print/JSON input bypasses slash-command auto-submit, so arm via env; the env var is
ignored outside `print`/`json` sessions):

```sh
OMP_HARNESS=1 omp -p "fix a typo in the README"    # goal comes from the prompt
OMP_HARNESS="goal text" omp -p                     # optional explicit goal
```

While active, `harness_status` reports the profile, scope roots, contract, and recorded boundary events.

At end of turn, if any boundary effect was approved during the turn, the gate emits one `HARNESS GATE` summary (all blocked/approved events + L2 verdict) and holds the settle once in the TUI (`session_stop` block, bounded at 3 attempts, never in `print`/`json`) until you reply — accept, or `reject` to steer a revert. The verdict annotates but never suppresses the gate: any approved boundary effect requires review.

## Requirements

- L1 needs a **native** `judge` role (`modelRoles.judge`, e.g. `typesafe/jev-1.14.0`). Treat this as required for the contained profile: judge-backed interceptor rules fail open per OMP semantics when it is missing, leaving only the lexical escape vocabulary.
- L2 uses the session model through `ctx.runEphemeralTurn`; hosts without it degrade as described above.

## Limitations

- **Bash is pattern+judge gated, not OS-contained.** The escape vocabulary, the interceptor prefilter, and the attempt record are lexical; a determined evasion (interpreter one-liners, exotic wrappers) can slip past them when the native judge is unavailable or fails. For real containment, run the task in an OS-level sandbox; this extension is a guardrail *placement* mechanism, not a sandbox.
- **L2 self-judges.** `runEphemeralTurn` sends the session's own conversation to the session model — the model that authored the call participates in judging it. Mitigated by provenance gating, untrusted-data framing in the rubrics, strict verdict enums, and fail-closed parsing; a native judge role is not reachable from the extension API. (Open question worth tracking upstream.)
- **Settings overrides are process-wide** (OMP runtime layer is per-process). They are cleared when the harness session is switched away and rewritten when it is re-entered, but in hosts with *concurrently active* sessions in one process, sibling sessions run with the relaxation applied while armed. The merged rule snapshot is also point-in-time: config edits mid-session don't reload until re-arm.
- **Gated tools**: `write`, `edit`, `apply_patch`, `ast_edit`. `lsp` workspace edits, `manage_skill`, and `memory_edit` can write but are not routed through the scope gate; `bash` writes to out-of-root paths are only caught when the interceptor prefilter matches.
- Scope containment is a symlink-resolved prefix check (TOCTOU races with concurrent filesystem changes remain).
- Classification heuristics are deliberately conservative; tune `HOST_RE` / `CONTAINED_RE` in `index.ts` to your task vocabulary.
- `/harness <goal>` auto-submits the goal only in the TUI; headless runs must arm with `OMP_HARNESS`.
- The `tool_approval_requested` → L2 answer path and the `session_stop` review block are exercised only when a boundary call passes L1; both degrade to "leave it to the user / never block headless" when unverified.