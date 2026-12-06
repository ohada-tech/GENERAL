# Autopilot

One button from an approved brief to a finished film, stopping only for decisions that are really the owner's.

## Flow
`engine.autopilotTick` runs every 15s from `jobs/worker.ts` (at most 3 due runs per tick).
Per run: guards (enabled, paused, pipeline, owner active) → `snapshot.buildSnap` → pure `decide.decide(snap)` → exactly one action inside one transaction (`actions.execute`), logged with a unique action key (INSERT OR IGNORE = idempotent).

Walk order in `decide.ts`: brief, concept, script, voice, storyboard, look, motion, images, animation, sound, edit, qa, review.

Decision types: `do` (one action), `ask` (question with options, effects, recommendation, optional deadline), `wait` (external work: ChatGPT bridge, agent worker, hf worker, client), `done`.

## Files
- `server/src/services/autopilot/` — `types.ts` (contract), `decide.ts` (pure), `snapshot.ts`, `actions.ts`, `engine.ts`, `deps.ts` (the only adapter to other modules), `store.ts`, `clock.ts` (quiet hours 00:00–08:00 Asia/Jerusalem), `active.ts`.
- `server/src/api/autopilot-routes.ts` — server-only routes (not in the cloud build).
- Supporting modules: `dna*`, `preflight*`, `quality*`, `script-gate/calibrate/fixcheck`, `voice-qa/respell/align`, `storyboard-qa`, `hf-ledger`, `edit-plan/inputs/probe`, `metrics*`, `worker-beats`.
- Web: `web/src/pages/AutopilotTab.tsx`, `web/src/pages/DnaPage.tsx`, `web/src/components/AutonomyCard.tsx`, `web/src/lib/autopilot.ts`.

## Trust levels
1 = stops at every gate; 2 = stops at script, images before animation and final; 3 = stops only at the final film (requires an explicit ack on start). Final approval always comes from an owner answer.
- Shadow mode (`autopilot-stops.ts`): for every removable stop, the last 20 owner answers to that stop's own question (`type = gate` and `autopilot_decisions.stop`, migration v31) across all projects are compared with the recommendation (`agreed`). Ops, payment, client-approval and info questions in the same step, operator answers and timeouts are not counted. Removing `concept` or `look` also turns off the trust-2 fallback stops (concept below the bar, a new character). At 18/20 or better the tab offers a button (owner only, `POST /api/autopilot/stops/:stop`) that removes the stop from the studio default. The list is stored in `meta.autopilot_stops_off` and every stops lookup (`policyStops(p, off)`, `decide.stopsOf`, the preflight plan) honors it. The final film can never be removed; restoring a stop is always allowed.
- Voice never blocks the edit: the voice gate is always timed, with a "continue, approve with the final" option. An unapproved take enters the edit provisionally (`voice.pick` with `provisional`). The final review names the take in the film, and approving the final also records the take approval (`mark voiceApproved`) when the owner never approved it himself.

## Money
- `hf-ledger.guardSpend` runs inside every paid dispatch: route, owner-only models, max per job, model-family cap, total cap, daily cap. Default cap is 0 on the route level, so nothing is spent unless a cap is set.
- Model-family caps per project (`policy.modelCaps`): Seedance 500, Kling 200, image models 150 credits. The ledger tracks each item's model (`hf_run_items.model`, migration v31); items without a model count as image (frames) or by the run's models when they all share one family; a clip whose family is still unknown counts toward both the Seedance and the Kling caps. v31 backfills old items (frames as image, clips from the shot's model). The ledger records the model actually handed to the worker, and an autopilot item whose shot moved to another family since approval is failed, not handed out. A breach refuses with code `family` and `{family, est, spent, cap}`, which becomes an owner payment question: raise that family cap, replace Seedance with the default model, or pause. `runLimits.capLeft` is also limited by the family cap of the run's waiting items.
- `ownerOnlyModels` defaults to `allow` (inside the Seedance family cap). `ask`, `replace` and per-shot `self` still work when chosen.
- Preflight cap default on the credits route comes from the video type (`preflight-facts.capPreset`): ad on Kling 400, ad with Seedance 750, lipsync with Seedance 800, app + cinematic 1000, product with a character 1500. The plan shows it as "תקרה לפי סוג". A cap the owner writes wins; a studio default cap is a ceiling (the lower of the two applies, and the plan shows both); on the unlimited route nothing is filled.
- A refusal becomes an untimed payment question (`pay:spend:<code>:<n>`), never a silent retry.
- Workers re-check `runLimits` before every item.
- Redo paths refuse to run outside Higgsfield (`mustExternal`), so nothing is paid outside the cap.

## Who may answer
- Owner = UI without a bearer token. Operator = a request with the operator token (`actorOf`).
- Payment questions, protected stops and effects that raise spend, allow owner-only models, record client approval or approve the final film are owner-only and need `ownerConfirmed`.
- An operator cannot set money, trust, route, model-family caps, owner-only models or client policy on start, and cannot loosen any of them through the preflight answers (`policyLoosened` → 403 `owner_only`), including indirectly: the policy is recomputed after the save, so a video type, style or shot change that raises the preset cap is refused and rolled back. The cap the owner last saw (owner preflight save or owner start) is kept in `meta.autopilot_owner_cap:<project>`; an operator start whose cap is above it (or above 0 when there is none) is refused.
- Removing a stop from the studio default is owner-only.

## Questions
- Timed questions auto-answer with the recommendation only outside quiet hours, and only if `decide` still returns the same question key.
- Pausing freezes the deadline.
- When the same open question is re-decided with a different `timed` (e.g. the next step started to cost credits), it is rewritten: new deadline or none, and the current `why`.
- Payment, ops and protected questions never auto-answer. The final film always waits.
- The images and new-character look stops are timed only when everything after them is free (`decide.freeAhead`: not the credits route, no active Higgsfield run, no paid animation ahead). Otherwise they wait for the owner.
- A key that repeats 5 times, or an error that repeats 3 times (per key or per tick), opens a `stuck:` question with an alert.

## Tests
`server/test/autopilot-decide.test.ts` (pure scenarios), `autopilot-engine.test.ts`, `autopilot-sim.test.ts` (full simulated production, no network, no paid calls).

## Data
Studio DNA (`dna.json` and docs) is imported at runtime through `POST /api/dna/import`. It is not part of this repository.
