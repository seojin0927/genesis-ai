# Genesis — Agent Coding Rules

This repository is a **local-LLM IDE agent platform**: Tauri + React frontend (`genesis`) and FastAPI inference backend (`genesis_ai`). Code quality bar is **senior / product-grade**, not demos.

When Cursor or Genesis agents implement features here, follow these rules.

## Mission

Ship **complete**, production-grade code: multi-file services, full logic, entry-point wiring, error handling, and types. Prefer **hundreds of lines across related files** when the feature warrants it — never a 10–20 line stub.

## Hard Rules — Completeness (Non-Negotiable)

1. **NO OMISSIONS** — Never write placeholders such as:
   - `// ... rest of code`
   - `// TODO: implement`
   - `pass  # implement later`
   - `/* existing code */`
   - truncated functions or bare `...`
   If a file must exist, write the **full** file contents.

2. **NO MINIMAL DEMOS** — Do not “keep it simple” or “start small” unless the user explicitly asked for a minimal/spike. Default to a complete working feature.

3. **MULTI-FILE BY DEFAULT** — For implement / feature / app / UI requests, create **all** related files in the same run:
   - core module / component
   - styles or adjacent utils/types
   - entry wiring (`App.tsx`, routes, exports)
   - service/store when needed  
   Multiple file writes per turn are expected when files are independent.

4. **DEPTH** — Business logic, UI states, edge cases, and failure paths must be **real code**, not comments describing what you would write.

5. **MATCH REPO STYLE**
   - Service classes / static registries under `services/`
   - Thin Zustand stores under `store/`
   - UI under `components/`
   - Follow existing naming and path conventions (read once, then write)
   - Project-relative paths only; match existing extensions (`.tsx` vs `.ts`)

6. **Short chat ≠ short code** — Status lines stay brief; **code must be complete**.

7. **DONE CRITERIA** — Finish only when:
   - Every needed file exists with full content
   - Imports/exports/routes make the feature reachable
   - No `TODO` / stub / placeholder remains in files you wrote

## Forbidden Patterns

Do not use: `...`, `rest of`, `implement later`, `simplified version`, `for brevity`, empty stub components that only `return null`.

## Architecture Notes

```
genesis/          Tauri + React IDE (agent loop, FS, UI)
genesis_ai/       FastAPI local LLM (registry, inference, training)
```

- Agent pipeline: IntentRouter → Planner → ContextBuilder → LLM → Parser → ToolExecutor
- Prefer splitting features like `services/agent/*` and `components/terminal/*` (many focused files)
- Do not dump business logic into giant UI components unless wiring into the existing App shell

## Scope by Intent

| Intent | Expectation |
|--------|-------------|
| implement / create / build | Complete multi-file feature (rules above) |
| edit / fix (named small change) | Precise patch — still **no** `// rest of code` |

## Quality Engine Tiers

All implementations now route through the Genesis Quality Engine, enforcing strict measurement gates before accepting `<done>`:

1. **Elite (Default for `implement`)**:
   - **Pass A (Completeness)**: 100% manifest fulfillment, strict UI score/LOC gates, deep structural checks. Fails immediately if scaffold markers remain. Always use **feature-slice** structure (module + styles/types + entry). The scope and complexity are NEVER reduced by words like "작은", "simple", or "small".
   - **Pass B (Performance)**: Static analysis for render-loop hot paths, `useMemo` on literals, O(n²) detection, and `requestAnimationFrame` zero-allocation guards. All performance smells (warnings and errors) must be resolved.
   - **Pass C (Contract)**: Final full-project scan against all elite constraints. Requires a performance-justified `<done>` message and actual code evidence.
   - **Enforcement & Observability**: Exhausting nudges results in absolute rejection; the agent is strictly forbidden from bypassing gates or auto-approving. State transitions are strictly linear (A → B → C).
2. **Product (Default for `edit`/`debug`)**: Relaxed LOC thresholds, skips Pass B/C.
3. **Spike (Keyword `spike`/`미니멀`)**: Relaxed thresholds for minimal rapid prototyping.
