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

# model-switch.diff

## What

OptChat follows t3's per-thread model picker in sessions t3 drives
(`T3CODE_THREAD_ID` set): `src/t3-model.ts` polls t3's state DB
(`$T3CODE_HOME/userdata/statev2.sqlite`, read-only, every 2.5 s; path
overridable with `OPTCHAT_T3_STATE_DB` for rigs) for the thread row's
`modelSelection` and switches Pi whenever it changes — including mid-turn.
While t3 names an explicit model, `restoreMain` no longer overrides it with the
profile's saved "main" ("respect an explicit model from t3; only restore main
when none was given"). `default` (t3's inherit slug) ends the follow so "main"
applies again. A follow-driven switch still records "main" (rememberMain), and
the deferred t3-tool cleanup runs after it. Started from `restoreMain`, so only
a profile-owning session follows; joined windows and one-shot probes never do.

## Why

t3 0.1.12 records a mid-thread model switch in its state but cannot apply it to
a live Pi session: the Pi adapter has no live `applyModelSelection` (Claude,
Codex, Antigravity, FX, Kiro and Grok adapters have one), turn starts re-apply
only the run's own selection, and bot jobs live inside one long agent turn — so
the switch reached Pi only after the job ended, if then. Verified in thread
`mcp:launch:830873a1…` (session 01a232e4): a switch to
`openrouter/z-ai/glm-5.3-flash` at 19:32 while the 18:36 turn was still running
left the session jsonl on `provider nvidia` throughout. Not restoreMain (it
runs at session open only), not Pi's registry or key env (the instance cache
advertises 229 openrouter models; OPENROUTER_API_KEY is in the pi process
env), not a slug mismatch (openrouter/z-ai/glm-5.3-flash is advertised).

## First-switch fix (c15f7a5, 2026-12-01)

The poller originally marked a switch  even when the apply callback
skipped it inside restoreMain's  window, so the FIRST explicit
choice (often set before/at session open) was silently lost and the session
stayed on the profile's saved main. The apply callback now returns 
only when the switch actually landed ( skip, unknown model and
 failure all return ), and the poller only records 
on success — the skipped choice is retried on a later tick. '
s  (false = rejected) is honored. Debug traces for the
whole follow are env-gated behind  (stderr).

Rig re-check (/tmp/msrig, fake state DB, RPC): openrouter → groq → nvidia
set before/mid-session each landed; get_state returned
openrouter/z-ai/glm-5.3-flash, groq/openai/gpt-oss-120b,
nvidia/z-ai/glm-5.3-flash in order, and the session jsonl shows all three
providers (2 openrouter / 2 groq / 4 nvidia message entries).

## How to apply

```
cd /home/box/src/pi-optchat
git apply patches/model-switch.diff   # or: cherry-pick the commit
```

New pi children pick it up on their next launch; the running session keeps the
old code until it ends. No t3-box restart is involved. Typecheck: `npm run check`.

## How to revert

```
git apply -R patches/model-switch.diff   # or: git reset --hard 997ba77
```

Sessions then keep the t3 0.1.12 behavior: picker switches apply at the next
turn instead of mid-turn, and restoreMain always re-applies the profile's saved
main on session open.
