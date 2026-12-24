# Phase 6 screenshots (Mirro AI)

**Every image in this folder was produced with the deterministic TEST provider** (the worker's `TestProvider`, only available under `NODE_ENV=test`), by `tests/e2e/specs/phase6-screenshots.spec.js`. Automated tests never call Gemini.

What the **real Gemini** runs did (two of three succeeded, one timed out; synthetic content, no screenshots because the three-request budget had no room for demonstration runs) is in [`docs/ai-live-smoke.json`](../../ai-live-smoke.json) and `docs/AI_FACILITATOR.md`.

| File | Shows |
|---|---|
| 01-ai-panel.png | The Mirro AI panel: three actions, example prompts, privacy notice, quota line |
| 02-cluster-selection.png | Six sticky notes selected; the panel counts them and enables Cluster |
| 03-clustered-sticky-notes.png | The result: three labelled pastel frames, notes moved in, original text kept (after Zoom to result) |
| 04-diagram-prompt.png | A diagram description typed into the panel |
| 05-url-shortener-architecture.png | The generated diagram: native shapes, anchored connectors, laid out by Dagre |
| 06-board-summary.png | The Board Summary frame: summary, key points, decisions, one sticky per action item |
| 07-ai-progress.png | A running job: the real stages (Queued, Reading board, Generating, Validating, Applying) |
| 08-ai-history.png | Recent AI activity: a finished-then-undone summary, a failed job with its reason, a finished diagram |
| 09-ai-undo.png | After Undo AI: the board is back to the six original notes; the job shows Undone and offers Redo AI |
| 10-two-browser-ai-sync.png | Two browsers: the diagram one user asked for appears for the other |

No API keys, tokens, invitation links or passwords appear in the images.
