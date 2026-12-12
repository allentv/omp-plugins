import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { lookup } from "@oh-my-pi/pi-coding-agent/config/registry";
import { existsSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";

/**
 * Dynamic Harness Extension
 *
 * Synthesizes a task-specific harness at turn start instead of running every
 * task against the static full tool surface and per-call approval prompts.
 *
 * Pipeline:
 *
 *   /harness <goal>
 *     -> before_agent_start: classify (L0 rules -> L2 LLM-judge escalation)
 *     -> apply profile: scoped tool surface, approval overrides,
 *        contract allow rules, interceptor question rule (L1 System One judge)
 *     -> tool_call: lexical scope gate (blocks out-of-root writes, records escapes)
 *     -> tool_approval_requested: L2 escalation judge answers pre-filtered prompts
 *     -> agent_end: representation gate — one summary of boundary effects
 *     -> session_stop: blocks settle once for TUI review when unvetted
 *        approved effects exist (bounded, never blocks headless)
 *
 * Guardrail relaxation is applied only when the L0 rule layer verified a git
 * root (workspace tracking exists) and the bash.patterns settings handle is
 * reachable (contract allow rules + escape prompts enforceable). Anything
 * uncertain fails toward "host" profile: normal guardrails, no overrides.
 *
 * State is per-session — each session re-runs the factory with fresh closure.
 */
export default function dynamicHarness(pi: ExtensionAPI) {
  const z = pi.zod;
  const settings = pi.pi.settings;

  pi.setLabel("Dynamic Harness");

  // --- Settings handles (dynamic relaxation restores them on exit) ---
  const overridden: Array<{ clearOverride: (scope: unknown) => void }> = [];
  const notes: string[] = [];

  function applyOverride(id: string, value: unknown): boolean {
    const handle = lookup(id);
    if (!handle) {
      notes.push(`settings handle missing: ${id} (layer skipped)`);
      return false;
    }
    handle.override(settings, value);
    overridden.push(handle);
    return true;
  }

  function clearOverrides(): void {
    for (const handle of overridden) handle.clearOverride(settings);
    overridden.length = 0;
  }

  // Debug diagnostics: logging must never break the harness flow.
  function debug(message: string): void {
    try {
      pi.logger.debug(`dynamic-harness: ${message}`);
    } catch {
      /* logger shape differs on this host; diagnostics are best-effort */
    }
  }

  // --- Per-session mode state ---
  let mode: "off" | "on" = "off";
  let goal = "";
  let profile: "host" | "contained" = "host";
  let roots: string[] = [];
  let contract: string[] = [];
  let pendingSynthesis = false;
  let scaffoldMessage: Record<string, unknown> | null = null;
  let originalActiveTools: string[] | null = null;

  interface BoundaryEvent {
    kind: "blocked" | "approved" | "denied" | "attempt";
    tool: string;
    target: string;
    detail: string;
    at: number;
  }
  const boundaryEvents: BoundaryEvent[] = [];
  function record(ev: BoundaryEvent): void {
    boundaryEvents.push(ev);
    if (boundaryEvents.length > 200) boundaryEvents.shift();
  }

  // Gate state carried from agent_end to session_stop.
  interface GateState {
    events: BoundaryEvent[];
    needsReview: boolean;
    blocks: number;
  }
  let gate: GateState | null = null;

  // Prompts we heard, so tool_approval_resolved can be attributed.
  const pendingApprovals = new Map<string, { target: string; answeredBy: "extension" | null }>();

  // --- Constants: host-bound tools hidden in the contained profile ---
  const HOST_BOUND: Record<string, true> = {
    browser: true,
    web_search: true,
    task: true,
    ask: true,
    computer: true,
    eval: true,
  };
  const WRITE_TOOLS: Record<string, true> = { write: true, edit: true, apply_patch: true, delete: true, move: true };

  // Escape shapes: prompt-level (still enforced under yolo), interceptor
  // prefilter, and tool_call recording all key off this same vocabulary.
  const ESCAPE_GLOBS = [
    "curl *",
    "wget *",
    "ssh *",
    "scp *",
    "rsync *",
    "nc *",
    "ncat *",
    "sudo *",
    "git push*",
    "gh pr create*",
    "docker run *",
    "podman run *",
  ];
  const ESCAPE_RE =
    /(?:^|[\s;&|(])(?:curl|wget|ssh|scp|rsync|ncat|nc|sudo)\s|\bgit\s+push\b|\bgh\s+pr\s+create\b|\b(?:docker|podman)\s+run\b/;

  // L1 rule: pattern is a 0ms prefilter; only pre-filtered calls cost a
  // batched native judge round-trip (judgment.attemptTimeoutMs bounded).
  // A yes means "violation" and delivers the steering message, per toolInterceptor
  // question semantics.
  const SANDBOX_INTERCEPTOR_RULE = {
    tools: ["bash", "eval"],
    pattern: String.raw`(?:^|[\s;&|(])(?:curl|wget|ssh|scp|rsync|ncat|nc|sudo)\s|\bgit\s+push\b|\bgh\s+pr\s+create\b|\b(?:docker|podman)\s+run\b`,
    flags: "i",
    question:
      "Does this command reach outside the repository workspace: network data transfer, sudo, writes under system paths, git push, or publishing? Answer yes only with specific evidence in the command itself.",
    threshold: 0.7,
    message:
      "HARNESS: the System One judge judged this command out of sandbox scope. Stay within the workspace; surface anything external in your final summary instead.",
  };

  // --- Frozen L2 rubrics (question text fixed before data, jevify-style) ---
  const SYNTHESIS_RUBRIC = [
    'Classify a task for a sandboxed execution harness. JSON only: {"profile":"contained|host","confidence":<0..1>,"reasons":["..."]}.',
    '"contained": small, self-contained, executable entirely inside one repository workspace with no external side effects (no git push/publish/deploy, no host config or credential access, no multi-system work).',
    '"host": anything ambiguous, multi-system, destructive, or with external side effects.',
    'Prefer "host" when evidence is mixed: a wrong "contained" relaxes guardrails incorrectly.',
    "",
    "Goal: ",
  ].join("\n");

  const APPROVAL_RUBRIC = [
    'You are the escalation judge for a sandboxed harness. A tool call was pre-filtered as suspicious. JSON only: {"verdict":"approve|deny","reason":"..."}.',
    "Approve only when the call is confined to the repository workspace: no network data transfer, no sudo, no writes outside the workspace, no git push or publishing, no credential access. When unsure, deny.",
    "",
    "Call: ",
  ].join("\n");

  const GATE_RUBRIC = [
    'Review boundary effects of one agent turn before they are shown to the user. JSON only: {"verdict":"clean|review","reason":"..."}.',
    '"clean": every effect is an ordinary in-workspace file/test change. "review": any external or irreversible effect (network, push, publish, host config) needs user confirmation.',
    "",
    "Effects: ",
  ].join("\n");

  // --- L2: LLM-as-judge escalation (session model via side turn) ---
  // Returns the parsed JSON object; each rubric declares its own field shape
  // (synthesis: profile/confidence/reasons; approval & gate: verdict/reason),
  // so callers validate the field they need.
  async function llmJudge(
    ctx: ExtensionContext,
    promptText: string,
  ): Promise<Record<string, unknown> | null> {
    if (!ctx.runEphemeralTurn) {
      debug("L2 unavailable: runEphemeralTurn absent on this host");
      return null;
    }
    try {
      const { replyText } = await ctx.runEphemeralTurn({
        promptText,
        tools: false,
        maxTokens: 300,
      });
      const match = replyText.match(/\{[\s\S]*\}/);
      if (!match) {
        debug("L2 returned no JSON: " + replyText.slice(0, 120));
        return null;
      }
      const parsed = JSON.parse(match[0]) as unknown;
      if (typeof parsed !== "object" || parsed === null) {
        debug("L2 reply was not a JSON object: " + replyText.slice(0, 300));
        return null;
      }
      return parsed as Record<string, unknown>;
    } catch (err) {
      debug(`L2 failed: ${err instanceof Error ? err.message : String(err)}`);
      return null; // judge unavailable -> callers decide (fail-open/fail-closed per site)
    }
  }

  // --- L0: deterministic classification ---
  interface RulesVerdict {
    profile: "host" | "contained";
    confidence: number;
    reasons: string[];
    escalate: boolean;
  }
  const HOST_RE =
    /\b(deploy|deployment|production|\bp\bprod\b|publish|release|ssh into|restart (the )?server|migrat(e|ion)|secret|credential|api key|password|payment|invoice)\b/i;
  const CONTAINED_RE =
    /\b(typo|whitespace|rename|one[- ]file|single file|self[- ]contained|sandbox|scratch|throwaway|regenerate|fix (the )?(test|lint|format|typos?)|update (the )?readme|comment)\b/i;

  function findGitRoot(start: string): string | null {
    let dir = resolve(start);
    for (let i = 0; i < 12; i++) {
      if (existsSync(join(dir, ".git"))) return dir;
      const parent = dirname(dir);
      if (parent === dir) return null;
      dir = parent;
    }
    return null;
  }

  function contractFor(root: string): string[] {
    const out: string[] = [];
    if (existsSync(join(root, "Cargo.toml"))) out.push("cargo test*", "cargo check*", "cargo clippy*");
    if (existsSync(join(root, "package.json")))
      out.push(
        "bun test*",
        "npm test*",
        "bun run lint*",
        "npm run lint*",
        "bun run check*",
        "bun run typecheck*",
      );
    if (existsSync(join(root, "mise.toml")) || existsSync(join(root, ".mise.toml")))
      out.push("mise run test*", "mise run lint*", "mise run check*", "mise run build*", "mise run coverage*");
    if (existsSync(join(root, "pyproject.toml")) || existsSync(join(root, "pytest.ini"))) out.push("pytest*");
    return out;
  }

  function classifyByRules(promptText: string, cwd: string): RulesVerdict {
    if (HOST_RE.test(promptText))
      return { profile: "host", confidence: 0.95, reasons: ["host-side signals in task text"], escalate: false };
    const gitRoot = findGitRoot(cwd);
    if (!gitRoot)
      return {
        profile: "host",
        confidence: 0.8,
        reasons: ["no git root: workspace tracking unavailable, relaxation refused"],
        escalate: false,
      };
    if (CONTAINED_RE.test(promptText)) {
      const explicit = /\b(sandbox|scratch|throwaway|self[- ]contained)\b/i.test(promptText);
      return {
        profile: "contained",
        confidence: explicit ? 0.9 : 0.75,
        reasons: [explicit ? "explicit sandbox markers" : "small-task signals", `git root ${gitRoot}`],
        escalate: false,
      };
    }
    return { profile: "host", confidence: 0.55, reasons: ["no decisive signal: uncertain"], escalate: true };
  }

  // --- Profile application ---
  async function applyContained(cwd: string): Promise<void> {
    const gitRoot = findGitRoot(cwd) ?? cwd;
    roots = [gitRoot];
    contract = contractFor(gitRoot);

    const bashHandle = lookup("bash.patterns");
    if (!bashHandle) {
      // Without contract/escape rule enforcement, relaxation is unsafe.
      profile = "host";
      notes.push("bash.patterns handle missing: staying on host profile");
      return;
    }

    const existingPatterns = (bashHandle.get(settings) as Array<Record<string, unknown>>) ?? [];
    applyOverride("tools.approvalMode", "yolo");
    applyOverride("bash.patterns", [
      ...existingPatterns,
      ...ESCAPE_GLOBS.map(match => ({ match, approval: "prompt" })),
      ...contract.map(match => ({ match, approval: "allow" })),
    ]);

    const hEnabled = lookup("toolInterceptor.enabled");
    const hRules = lookup("toolInterceptor.rules");
    if (hEnabled && hRules) {
      const existingRules = (hRules.get(settings) as Array<Record<string, unknown>>) ?? [];
      applyOverride("toolInterceptor.enabled", true);
      applyOverride("toolInterceptor.rules", [...existingRules, SANDBOX_INTERCEPTOR_RULE]);
    } else {
      notes.push("toolInterceptor handles missing: L1 judge layer skipped");
    }

    if (originalActiveTools === null) originalActiveTools = pi.getActiveTools();
    const active = pi.getActiveTools().filter(n => !HOST_BOUND[n] && !n.startsWith("mcp__"));
    await pi.setActiveTools([...active, "harness_status"]);
  }

  function scaffoldFor(): string {
    return [
      `HARNESS MODE active (profile: ${profile}; goal: ${goal || "unspecified"})`,
      profile === "contained"
        ? `Scope roots: ${roots.join(", ")}. All file writes and command effects must stay inside these roots.`
        : "Scope: normal guardrails are in effect; no relaxation is active.",
      contract.length
        ? `Verification contract (pre-approved): ${contract.join(", ")}`
        : "Verification contract: none pre-approved; run the repo's own checks.",
      "Guardrail contract: work in scope proceeds without prompts. Out-of-scope calls are blocked with a reason; external requests are reviewed once at end of turn by the harness gate.",
      "Stop condition: the repository's own checks pass (contract commands exit 0).",
      "Representation: do not ask the user questions mid-task. If something is blocked or needs an external action, keep working and present it in your final summary — the harness gate surfaces boundary effects there.",
    ].join("\n");
  }

  // --- Headless arming: OMP_HARNESS=<goal|1> arms the harness before the
  // first prompt, so print/JSON runs (whose input bypasses slash commands)
  // get the same synthesis as the TUI's /harness command. ---
  pi.on("session_start", (_event, ctx) => {
    const raw = process.env.OMP_HARNESS;
    if (!raw || ctx.agent.kind === "sub" || mode === "on") return;
    goal = /^(1|true|on)$/i.test(raw.trim()) ? "" : raw.trim();
    mode = "on";
    pendingSynthesis = true;
    scaffoldMessage = null;
    profile = "host";
    pi.appendEntry("harness-control", { mode: "on", goal, source: "env" });
    debug(`armed via OMP_HARNESS (goal: ${goal || "from prompt"})`);
    ctx.ui.notify("Harness armed via OMP_HARNESS", "info");
  });

  // --- Commands ---
  pi.registerCommand("harness", {
    description: "Enter/exit dynamic harness mode for a self-contained task",
    handler: async (args, ctx) => {
      const arg = args.trim();
      if (mode === "on" && (arg === "" || arg === "off")) {
        mode = "off";
        clearOverrides();
        pendingSynthesis = false;
        scaffoldMessage = null;
        gate = null;
        if (originalActiveTools) {
          await pi.setActiveTools(originalActiveTools);
          originalActiveTools = null;
        }
        pi.appendEntry("harness-control", { mode: "off" });
        ctx.ui.notify("Harness off — original tools and approvals restored", "info");
        return;
      }
      if (mode === "on") {
        ctx.ui.notify("Harness is already on; use /harness off first", "warning");
        return;
      }
      goal = arg.replace(/^(on|status)\b/i, "").trim();
      mode = "on";
      pendingSynthesis = true;
      scaffoldMessage = null;
      profile = "host";
      roots = [];
      contract = [];
      boundaryEvents.length = 0;
      pi.appendEntry("harness-control", { mode: "on", goal });
      debug(`command fired (goal: ${goal || "from prompt"})`);
      const active = pi.getActiveTools();
      if (!active.includes("harness_status")) await pi.setActiveTools([...active, "harness_status"]);
      ctx.ui.notify("Harness armed — profile synthesizes on the next prompt", "info");
      if (goal) {
        // Let the command's own submission settle first; omitting deliverAs
        // then starts the goal as a fresh prompt (TUI and print/JSON alike).
        await ctx.waitForIdle();
        pi.sendUserMessage(goal);
      }
    },
  });

  // --- Status tool ---
  pi.registerTool({
    name: "harness_status",
    label: "Harness Status",
    description: "Show the active harness profile, scope roots, contract, and recorded boundary events",
    parameters: z.object({}),
    defaultInactive: true,
    async execute(_id, _params, _signal, _onUpdate, ctx) {
      const state = {
        mode,
        profile,
        goal,
        roots,
        contract,
        boundaryEvents: boundaryEvents.slice(-20),
        degraded: notes,
      };
      const lines = [
        `mode: ${mode}  profile: ${profile}`,
        goal ? `goal: ${goal}` : "",
        roots.length ? `scope roots: ${roots.join(", ")}` : "",
        contract.length ? `contract: ${contract.join(", ")}` : "",
        `boundary events: ${boundaryEvents.length}`,
        ...notes.map(n => `note: ${n}`),
      ].filter(Boolean);
      return { content: [{ type: "text", text: lines.join("\n") }], details: state };
    },
  });

  // --- Synthesis ---
  pi.on("before_agent_start", async (event, ctx) => {
    if (ctx.agent.kind === "sub" || mode !== "on") return;

    // Any newly delivered batch releases the gate hold: user steering
    // supersedes review. Must run before the synthesis early-returns below.
    gate = null;

    if (!pendingSynthesis) return;
    if (event.reason === "revive") return;
    if (scaffoldMessage) return { message: scaffoldMessage }; // re-entry: same staged message

    const promptText = String(event.prompt ?? "");
    let verdict = classifyByRules(promptText, ctx.cwd);
    if (verdict.escalate) {
      const judged = await llmJudge(ctx, SYNTHESIS_RUBRIC + goal + "\n\nTask:\n" + promptText.slice(0, 1500));
      const chosen = judged?.profile;
      if (chosen === "contained" || chosen === "host") {
        verdict = {
          profile: chosen,
          confidence: typeof judged?.confidence === "number" ? judged.confidence : 0.8,
          reasons: [
            "L2 LLM-judge escalation",
            Array.isArray(judged?.reasons) ? judged.reasons.join("; ") : "",
          ].filter(Boolean),
          escalate: false,
        };
      } else {
        debug(`L2 synthesis verdict unusable: ${JSON.stringify(judged).slice(0, 200)}`);
        verdict = { ...verdict, profile: "host", reasons: [...verdict.reasons, "escalation unavailable: fail-safe to host"] };
      }
    }
    profile = verdict.profile;
    if (profile === "contained") await applyContained(ctx.cwd);
    debug(
      `synthesized profile=${profile} confidence=${verdict.confidence} reasons=${verdict.reasons.join("; ")}${
        roots.length ? ` roots=${roots.join(",")}` : ""
      }${notes.length ? ` degraded=${notes.join("; ")}` : ""}`,
    );

    scaffoldMessage = {
      customType: "harness-scaffold",
      content: scaffoldFor() + (notes.length ? `\nDegraded layers: ${notes.join("; ")}` : ""),
      display: false,
      attribution: "agent",
    };
    if (notes.length) ctx.ui.notify(`Harness degraded: ${notes.join("; ")}`, "warning");
    return { message: scaffoldMessage };
  });

  pi.on("agent_start", () => {
    pendingSynthesis = false;
  });

  // --- L0 scope gate on writes; record escape attempts for L1/L2 to judge ---
  pi.on("tool_call", async (event, ctx) => {
    if (ctx.agent.kind === "sub" || mode !== "on" || profile !== "contained") return;
    const input = (event.input ?? {}) as Record<string, unknown>;

    if (WRITE_TOOLS[event.toolName]) {
      const raw = input.path ?? input.file ?? input.filePath ?? input.dst;
      if (typeof raw === "string" && roots.length) {
        const abs = resolve(ctx.cwd, raw);
        const inside = roots.some(r => abs === r || abs.startsWith(r + sep));
        if (!inside) {
          record({
            kind: "blocked",
            tool: event.toolName,
            target: abs,
            detail: "write outside scope roots",
            at: Date.now(),
          });
          return {
            block: true,
            reason: `HARNESS: ${abs} is outside the scope roots (${roots.join(", ")}). Stay in scope; present external requests in your final summary.`,
          };
        }
      }
      return;
    }

    if (event.toolName === "bash" && ESCAPE_RE.test(String(input.command ?? ""))) {
      // Not blocked here: the L1 interceptor judges it next; if it passes,
      // the escape prompt routes to tool_approval_requested for the L2/user
      // decision, which records the outcome. An "attempt" with no matching
      // outcome was blocked before reaching approval.
      record({
        kind: "attempt",
        tool: "bash",
        target: String(input.command ?? "").slice(0, 200),
        detail: "escape-shaped command entered approval pipeline",
        at: Date.now(),
      });
    }
  });

  // --- L2 answers pre-filtered approval prompts (one call, then user) ---
  pi.on("tool_approval_requested", async (event, ctx) => {
    if (ctx.agent.kind === "sub" || mode !== "on") return;
    pendingApprovals.set(event.approvalId, { target: event.prompt.full ?? event.prompt.compact ?? "", answeredBy: null });
    if (!event.answerable) return;
    if (event.safetyChecks && event.safetyChecks.length > 0) return;
    // Critical-command prompts stay with the user, always.
    if (/critical|rm -rf|fork bomb|shutdown|\/etc\/passwd/i.test(event.prompt.full ?? "")) return;

    const judged = await llmJudge(ctx, APPROVAL_RUBRIC + (event.prompt.full ?? event.prompt.compact ?? ""));
    if (!judged || typeof judged.verdict !== "string") return; // no L2 -> leave the prompt to the user (fail-closed)
    const reason = typeof judged.reason === "string" ? judged.reason : "";
    const entry = pendingApprovals.get(event.approvalId);
    if (entry) entry.answeredBy = "extension";
    if (judged.verdict === "approve") {
      ctx.resolveToolApproval(event.approvalId, "once");
      record({
        kind: "approved",
        tool: event.toolName,
        target: entry?.target ?? "",
        detail: `L2 judge: ${reason}`,
        at: Date.now(),
      });
    } else if (judged.verdict === "deny") {
      ctx.resolveToolApproval(event.approvalId, "deny");
      record({
        kind: "denied",
        tool: event.toolName,
        target: entry?.target ?? "",
        detail: `L2 judge: ${reason}`,
        at: Date.now(),
      });
    }
  });

  pi.on("tool_approval_resolved", event => {
    const entry = pendingApprovals.get(event.approvalId);
    if (!entry) return;
    pendingApprovals.delete(event.approvalId);
    if (!entry.answeredBy) {
      // User answered (or it was refused): keep the outcome in the audit trail.
      const answer = String(event.approved);
      record({
        kind: /deny/i.test(answer) || answer === "false" ? "denied" : "approved",
        tool: "prompt",
        target: entry.target.slice(0, 200),
        detail: `resolved by ${event.by}`,
        at: Date.now(),
      });
    }
  });

  // --- Representation gate ---
  pi.on("agent_end", async (_event, ctx) => {
    if (ctx.agent.kind === "sub" || mode !== "on") return;
    if (gate) return; // previous gate still awaiting review; don't stack
    if (!boundaryEvents.length) return;
    const events = boundaryEvents.splice(0);
    const approved = events.filter(e => e.kind === "approved");

    const verdict = approved.length
      ? await llmJudge(ctx, GATE_RUBRIC + JSON.stringify(approved, null, 1))
      : null;
    const verdictName = typeof verdict?.verdict === "string" ? verdict.verdict : null;
    const verdictReason = typeof verdict?.reason === "string" ? verdict.reason : "";

    const needsReview = approved.length > 0 && verdictName !== "clean";
    const verdictLine = verdictName
      ? `gate verdict: ${verdictName} — ${verdictReason}`
      : approved.length
        ? "gate verdict: unavailable — unvetted effects require review"
        : "gate verdict: no approved boundary effects";

    const summary = [
      "HARNESS GATE — boundary effects this turn",
      ...events.map(e => `- [${e.kind}] ${e.tool}: ${e.target} — ${e.detail}`),
      verdictLine,
      needsReview
        ? "These effects need your review. Reply to accept them, or reply \"reject\" to have the agent revert them."
        : "Nothing external crossed the boundary; no action needed.",
    ].join("\n");

    pi.sendMessage(
      { customType: "harness-gate", content: summary, display: true, attribution: "agent" },
      { deliverAs: "nextTurn" },
    );
    pi.appendEntry("harness-gate", { needsReview, events });

    if (needsReview) gate = { events, needsReview: true, blocks: 0 };
  });

  // --- One bounded block at representation (TUI only) ---
  pi.on("session_stop", (_event, ctx) => {
    if (mode !== "on" || !gate) return;
    // Consume the gate on every path that does not block, so a released or
    // headless session can gate future turns again.
    if (!ctx.hasUI || ctx.hasPendingMessages()) {
      gate = null;
      return;
    }
    gate.blocks += 1;
    if (gate.blocks > 3) {
      gate = null;
      return; // safety valve: never soft-lock the session
    }
    return {
      decision: "block" as const,
      reason:
        "HARNESS GATE: this turn produced boundary effects that need review (see the HARNESS GATE message). Reply to accept, or reply \"reject\" to have them reverted.",
    };
  });

  // --- Teardown ---
  pi.on("session_shutdown", () => {
    clearOverrides();
  });
}