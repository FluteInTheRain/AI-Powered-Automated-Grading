# Live capacity test: design

Approved by the owner on 2026-12-28.

**Why.** `docs/load-test.md` only covers a local run with a fake grader. Nobody has measured real grading time or how the
deployed Workers behave under load. The owner wants to know what the live app can take, with one command and no clicks.

**Goals.** Web latency and errors of `teacher-app` at 5, 20 and 50 requests per second. Time, errors and score
consistency of `grading` with 1, 5, 10 and 20 submissions at once.

**Non-goals.** Using up the AI allowance (it would stop grading until 00:00 UTC), changing or redeploying the app,
measuring the queue and submit path of `teacher-app` (Turnstile blocks scripts there, and its rows cannot be deleted).

**Limits.** At most 4,400 web requests and 36 graded submissions (about 3,600 Neurons). The run refuses to start when
today's Neuron use cannot be read or too little is left. It stops when more than 5% of the requests of a level fail. A
submission without AI feedback counts as a failure, because the app returns 200 for it. Rows are named `LOADTEST`;
they are deleted only after the owner agrees.

**Approaches.** (1) Attempts opened by hand on `teacher-app`: covers the queue, not automatic. (2) Script against the
public API of `grading` plus web load on `teacher-app`: **picked**, automatic and on the live app. (3) Staging copy:
covers everything, but is not the live app and shares the same AI allowance.

## Addendum: the full exam flow on the live app (approved 2026-12-28)

The owner chose the live app over a staging copy for the queue and submit path too. `scripts/live_exam_test.mjs` plays 30
students on `teacher-app`. Each answers one question for real and leaves four blank, so 150 questions pass through the
queue for about 3,000 Neurons.

Turnstile stays on. `app-worker/src/loadtest_key.ts` lets a request skip it only with the `LOADTEST_KEY` secret and only on
an exam titled `LOADTEST ...`. The secret exists only while the test runs. The rows stay, because submissions are
append-only; they belong to a separate `loadtest` teacher and the exam closes after 30 minutes.
