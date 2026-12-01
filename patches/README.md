# t3-deferred-tools.diff

## What

OptChat keeps the t3 bridge's deferred tool exposure after a model switch.
Two additions in `src/index.ts`:

1. `dropDeferredBridgeTools(model)` — after OptChat restores the profile's main
   model (and on every `model_select`), if the current model does not use the
   `openai-completions` API, remove every still-active tool that is
   `mcp__t3-code__*` with `exposure: "deferred"` from the active loadout.
   Tools with other exposures (the three always-direct t3 tools) and the
   `mcp__t3_code__` aliases are untouched. No-op on completions models.
2. `restoreMain` calls it after a successful restore, including when the
   profile's model is already current (resume with a stale eager loadout).

## Why

The t3 bridge (embedded in the t3 binary, `reconcileDiscovery`) force-activates
all 88 `mcp__t3-code__*` schemas whenever `ctx.model.api === "openai-completions"`
— completion gateways can drop calls to undeclared tools — and nothing ever
deactivates them afterwards. A launch without `--model` (the t3 launch shape)
starts on Pi's own first available model (completions), so the schemas are
activated before OptChat's `restoreMain` switches to the profile model; with a
responses-api profile model (e.g. `groq-resp`) the schemas stayed declared:
~17.1K input tokens → Groq free tier 413 on first turns. Measured live
(pre-patch: 98 tools declared; post-patch: 13 tools / 5,770 input tokens).

The model picker keeps working: no `--model` pin is added, and a user model
switch re-runs the same logic through the `model_select` hook (the bridge
re-activates its schemas itself when a completions model becomes current).

## How to apply

```
cd /home/box/src/pi-optchat
git apply patches/t3-deferred-tools.diff   # or: git am / cherry-pick the commit
```

Pi loads the extension from `src/index.ts`, so no build step is needed; new pi
children pick it up on their next launch. Typecheck with `npm run check`.

## How to revert

```
git apply -R patches/t3-deferred-tools.diff
```

or reset the branch. Reverting restores the pre-patch behavior: launches
without `--model` on a responses-api profile model declare all t3 schemas
eagerly again (~17.1K tokens → 413 on Groq's 8K TPM free tier).

## Test results (2026-12-01, local capture rig + live)

- Rig, launch without `--model`, profile main = groq-resp (responses), capture
  proxy: pre-patch 98 tools / 43,671 bytes eager; post-patch 13 tools / 17,503
  bytes with `tool_search` declared and only the 3 direct t3 tools.
- Rig, RPC mid-session `set_model` completions → responses: next request
  13 tools / 18,084 bytes (deferral restored on a live switch too).
- Live vpsbot (project default groq-resp, no `--model`): first request input
  5,770 tokens, assistant replied; second thread showed the tool_search call
  round trip (+1,918 tokens of search result in the follow-up request).
  Both threads' tails hit Groq free-tier rate limits (429/413 TPM, Requested
  8,239) from repeated turns in one minute — the 8K TPM free tier cannot
  sustain multi-call turns; unrelated to the exposure bug. vpsbot was rolled
  back to nvidia/z-ai/glm-5.3-flash per the rollout plan.
