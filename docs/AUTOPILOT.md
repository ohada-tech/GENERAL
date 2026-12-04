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

## Money
- `hf-ledger.guardSpend` runs inside every paid dispatch: route, owner-only models, max per job, total cap, daily cap. Default cap is 0, so nothing is spent unless the owner sets a cap.
- A refusal becomes an untimed payment question (`pay:spend:<code>:<n>`), never a silent retry.
- Workers re-check `runLimits` before every item.
- Redo paths refuse to run outside Higgsfield (`mustExternal`), so nothing is paid outside the cap.

## Who may answer
- Owner = UI without a bearer token. Operator = a request with the operator token (`actorOf`).
- Payment questions, protected stops and effects that raise spend, allow owner-only models, record client approval or approve the final film are owner-only and need `ownerConfirmed`.
- An operator cannot set money, trust, route or client policy on start.

## Questions
- Timed questions auto-answer with the recommendation only outside quiet hours, and only if `decide` still returns the same question key.
- Pausing freezes the deadline.
- Payment, ops and protected questions never auto-answer.
- A key that repeats 5 times, or an error that repeats 3 times (per key or per tick), opens a `stuck:` question with an alert.

## Tests
`server/test/autopilot-decide.test.ts` (pure scenarios), `autopilot-engine.test.ts`, `autopilot-sim.test.ts` (full simulated production, no network, no paid calls).

## Data
Studio DNA (`dna.json` and docs) is imported at runtime through `POST /api/dna/import`. It is not part of this repository.
