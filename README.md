# AI-Powered Automated Grading

**English** | [Tiếng Việt](README.vi.md)

**Reproducible, auditable grading of programming assignments with small LLMs, and a Cloudflare-native teacher app built on top of it.**

[![CI](https://github.com/FluteInTheRain/AI-Powered-Automated-Grading/actions/workflows/ci.yml/badge.svg)](https://github.com/FluteInTheRain/AI-Powered-Automated-Grading/actions/workflows/ci.yml)
[![Live demo](https://img.shields.io/badge/demo-grading.khangnguyen.workers.dev-f38020?logo=cloudflare&logoColor=white)](https://grading.khangnguyen.workers.dev)
[![Python 3.12](https://img.shields.io/badge/python-3.12-3776ab?logo=python&logoColor=white)](requirements.txt)
[![TypeScript](https://img.shields.io/badge/typescript-Hono%20on%20Workers-3178c6?logo=typescript&logoColor=white)](app-worker)
[![React 18](https://img.shields.io/badge/react-18-61dafb?logo=react&logoColor=black)](app-ui/package.json)
[![License: MIT](https://img.shields.io/badge/license-MIT-green)](LICENSE)

A personal project with two parts that share one grader:

- **A research question.** Can a model with **at most 7B parameters** grade code so that the **same
  submission always gets the same score**, and can a teacher see exactly why?
- **A product built on the answer.** A small teacher app that runs entirely on Cloudflare's **Free plan**:
  teachers build multi-question exams, students submit once, and the AI grades every question in the
  background with a full audit trail. Students can appeal a score, and the teacher and the developer each get a
  page of statistics.

Most "LLM grader" demos ask one model for one holistic score. That score drifts from run to run, and nobody can
audit it. This project takes a different design:

- **Correctness comes from running the code.** The student's function is executed against test cases in a
  sandbox. No LLM is involved, so this part is deterministic by construction.
- **Every other rubric dimension is a small, closed question.** Efficiency, code style and edge-case handling
  each get one narrow prompt whose answer is constrained by a JSON schema (a boolean or a short ordinal level),
  never free text.
- **The final score is plain Python.** It is a fixed weighted sum of the parts. The LLM never produces or
  adjusts a number.

## Try it

| What | Link | Notes |
|---|---|---|
| Public demo | https://grading.khangnguyen.workers.dev | No login. Create a problem, share the exam link, submit as a student, then review scores and the full LLM audit trail. One question per exam. |
| Teacher app | https://teacher-app.khangnguyen.workers.dev | Teacher pages sit behind Cloudflare Access and are limited to the author's email, so a visitor cannot sign in. Student exam links open without a login. The architecture, tests and CI are in this repo. |

## Contents

- [Results](#results)
- [How grading works](#how-grading-works)
- [The teacher app](#the-teacher-app)
- [Tech stack](#tech-stack)
- [Repository layout](#repository-layout)
- [Getting started](#getting-started)
- [Running the experiments](#running-the-experiments)
- [Testing and CI/CD](#testing-and-cicd)
- [Deployment](#deployment)
- [Limitations](#limitations)
- [Status and roadmap](#status-and-roadmap)
- [Documentation](#documentation)
- [License](#license)

## Results

All numbers below come from `experiments/` runs unless stated otherwise. The full tables, method and caveats are
in [`docs/report/results.md`](docs/report/results.md).

**Consistency.** Model: Qwen2.5-Coder-7B-Instruct (Q4_K_M) served by llama.cpp; temp=0; fixed seed. Each sample
was graded 100 times.

| Condition | Samples | Exact-match rate |
|---|---|---|
| Sequential requests, no batching | 4 clean-correct submissions | 1.0 on all 4 |
| Batched serving (`--parallel 4`, 8 concurrent clients) | same 4 | 1.0 on all 4 |
| Both conditions | 4 submissions with subtle bugs or exponential time | 1.0 on all 4 |

Each individual rubric check also produced exactly one distinct value across all 100 runs.

**Ablation.** Does decomposing the rubric help? The table shows Spearman ρ against the dataset's reference
labels, over 65 samples (16 problems).

| Arm | What the LLM does | ρ |
|---|---|---|
| `free_form` | One prompt, one holistic score | 0.60 |
| `hybrid_freeform` | Sandbox scores correctness; one free-form prompt scores everything else | 0.85 |
| `hybrid_decomposed` (this design) | Sandbox scores correctness; one schema-constrained prompt per dimension | **0.88** |

Every decomposition step improved agreement. Because prompting plus structured decoding already met the targets
(>98% exact-match, good agreement), the planned LoRA fine-tuning phase was **not needed**, and it was skipped by
a recorded go/no-go check.

**Code style does not penalise missing comments.** The first style prompt never mentioned comments, and on a
32B model every correct but uncommented sample scored `medium` (0 of 16 `clean`). After stating that comments,
docstrings and type hints are optional, 13 of 16 score `clean`. This was a one-call-per-sample measurement on
Workers AI, not a consistency test: see the caveats in [`docs/report/results.md`](docs/report/results.md).

> **Read these numbers with their caveats.**
> - The reference labels for efficiency and code style were annotated by one person, the author, so the ρ values
>   are a pipeline sanity check. They are not agreement with human graders. See [`data/script.md`](data/script.md).
> - "1.0 at n=100" means no inconsistency was detected at that sample size. It does not prove the grader is
>   deterministic: one manual test session did see a check flip between two identical calls.
> - The ablation ran before the current zero-credit rule (code that does not run, or passes no test, scores 0 on
>   every dimension) and before the style-prompt change. It has not been rerun since, so the numbers describe the
>   earlier prompts.

## How grading works

![Grading pipeline: a sandbox run for correctness, three independent LLM checks, a fixed weighted sum, then feedback text](docs/img/pipeline.svg)

| Step | Code | Notes |
|---|---|---|
| Run tests | [`src/grader/sandbox.py`](src/grader/sandbox.py) | The only source of correctness. If the code fails to compile or passes 0 tests, every dimension scores 0, so the LLM cannot give partial credit to a stub. |
| LLM checks | [`src/grader/rubric_checks.py`](src/grader/rubric_checks.py), [`prompts/`](prompts/) | One independent call per dimension. The output is validated against the pydantic models in [`src/grader/schemas.py`](src/grader/schemas.py). |
| Determinism knobs | [`src/grader/llm_client.py`](src/grader/llm_client.py) | temperature=0, a fixed seed and JSON-schema-constrained decoding, set in one place. Every call is appended to a `call_log` for the audit trail. |
| Score | [`src/grader/aggregator.py`](src/grader/aggregator.py) | A weighted sum with the rubric weights (for example 60/15/15/10). |
| Orchestration | [`src/grader/pipeline.py`](src/grader/pipeline.py) | `grade()` is a single sequential function. It uses no agent framework, so there is no extra layer where non-determinism could leak in. |

The design rationale and the literature behind it are in [`docs/architecture.md`](docs/architecture.md).

## The teacher app

A teacher logs in, builds an exam from a question bank (or their own questions), and shares a link. A student
opens the link, works through all the questions, and submits **once**. Every question is graded in parallel and
the student sees one result for the whole exam.

![Teacher app architecture on Cloudflare: Access and Turnstile in front of a Worker, Queues, D1, Durable Objects, R2 and the Python grading Worker](docs/img/teacher-app.svg)

**What it does**
- **Exams.** A catalog of 66 bank problems in 8 topics, each with a title, category and difficulty, shown in a searchable,
  filterable picker, plus teacher-authored problems (through the API, or up to 20 at once from a JSON file with the "Nhập từ file" dialog; the UI has no single-problem authoring form yet). An exam has up
  to 20 weighted questions, a deadline and a time limit.
- **Rubric weights and Settings.** Each exam stores its own four criterion weights (summing to 100) at creation. The
  default comes from the teacher's Settings page (default weights and time limit), else from each problem. Weights
  cannot be edited afterwards, so one exam is never graded two ways.
- **Student flow.** Name and Turnstile check, then the questions appear with a server-side clock. "Run Tests"
  checks the public cases per question; one confirmed "Nộp bài" submits everything. A reload resumes the attempt,
  and a receipt code lets the student look the score up later. The interface and the AI's line-by-line feedback are in
  Vietnamese.
- **Background grading.** Submit stores one submission and one job per question in a single D1 batch and
  answers at once. A queue consumer grades each question through the Python Worker, writes the score and stores the
  full LLM prompts and raw responses in R2. Jobs are retried safely, a stuck job can be re-queued, and a blank
  answer is scored 0 without a sandbox run or an LLM call.
- **Scores are append-only.** Score revisions and submissions cannot be updated or deleted (SQL triggers), so a
  later change adds a revision instead of overwriting the AI score.
- **Appeals.** With the receipt code, a student appeals a scored question (one appeal per question, up to 1000
  characters). The teacher opens an appeals page per exam, sees the code, the score history and exactly what the AI
  was asked and answered (read from R2), and decides: upheld, rejected, or adjusted to a new score. An adjustment is a
  new score revision with a note. A daily Cron expires appeals left open for 14 days. There is no email, so the student
  reads the outcome by entering the receipt code again.
- **Teacher statistics.** A page per exam with the score histogram, pass rate per question, mean per criterion and
  appeal counts, all computed from D1.
- **CSV export.** The results page has a "Xuất CSV" button: one row per student with the per-question scores (latest
  revision, so appeal adjustments count), the total and the four criteria, in a file Excel opens with Vietnamese names.
- **Similarity signal.** A "Bài giống nhau" panel on the results page lists pairs of submissions whose normalized code
  is very close (renamed variables and comments do not hide a copy). It is a hint to look again, never a verdict, and
  it changes no score. Details in [`docs/similarity-check.md`](docs/similarity-check.md).
- **Test-suite check.** The import dialog has a "Kiểm tra bộ test" button. It runs a capped set of deterministic
  mutations of the reference solution (flipped comparisons, off-by-one bounds, dropped guards) against the problem's
  tests and lists the changes that still pass every test, so a weak suite shows up before the exam. At most 30
  mutants run per check, and the score is a lower bound because some survivors behave like the original.
- **Observed difficulty.** The "Độ khó thực tế" page compares each problem's declared difficulty with the share of
  first attempts that pass every hidden test, across the teacher's own exams, with a confidence interval. It flags a
  label only when the whole interval sits outside the expected band and shows "not enough data" below 20 attempts.
  It is a hint about the label and the sample and never changes a label.
- **Kill switches.** The `DISABLED_FEATURES` variable turns off `similarity`, `csv_export`, `bulk_import` or
  `appeals` without a code change; a disabled route answers 404 and writes nothing. See
  [`docs/runbook.md`](docs/runbook.md) and [ADR 0006](docs/adr/0006-feature-flags-as-kill-switches.md).
- **Developer page** (`/teacher/admin`, limited to an `ADMIN_EMAILS` allowlist). A determinism canary: once a day a
  Cron grades one fixed input and compares the score and a hash of the raw LLM responses with the first run of the same
  model and input version, so a drift shows up as a mismatch. Also grading health for the last 14 days (outcomes,
  durations) read from Analytics Engine, and an overturn signal from appeals. The overturn signal covers only disputed
  submissions and one teacher decides each, so it is a biased signal, not accuracy and not agreement with human graders.
- **AI Gateway.** The grading Worker calls Workers AI through an AI Gateway with the response cache turned off, because
  a cache hit would fake the score consistency this project measures. Token counts and per-call latency are read in the
  Cloudflare dashboard.
- **Abuse limits.** Rate limiting per IP and per attempt, and a Turnstile check when an attempt starts and when an appeal
  is filed.

**Why each Cloudflare product is there**

| Product | Job in the app |
|---|---|
| Workers (TypeScript, Hono) | The API, the queue consumer and the static React UI |
| Access | Teacher login, verified again inside the Worker (fails closed) |
| D1 | Teachers and their settings, problems, exams, attempts, submissions, append-only score revisions, appeals, canary runs |
| Queues | Grading runs in the background; at-least-once delivery handled by idempotent jobs |
| Durable Objects | The authoritative clock of an attempt and a one-submit-at-a-time claim |
| R2 | The full LLM audit trail of every graded submission |
| Rate Limiting, Turnstile | Per-IP and per-attempt limits; a bot check when an attempt starts or an appeal is filed |
| Cron Triggers | Daily at 03:17 UTC: expire stale appeals and run the determinism canary |
| Analytics Engine | One data point per grading attempt, read by the developer page |
| Workers AI + AI Gateway + service binding | The Python grading Worker calls the model through a Gateway with cache off; the TypeScript app calls the grader |

The design is in [`docs/superpowers/specs/2026-11-25-teacher-app-cloudflare-design.md`](docs/superpowers/specs/2026-11-25-teacher-app-cloudflare-design.md);
the appeals and observability designs are next to it in `docs/superpowers/specs/`, and the decisions behind the developer page are in [`docs/adr/`](docs/adr/). The runbook and API are in [`app-worker/README.md`](app-worker/README.md).

## Tech stack

| Area | Technology |
|---|---|
| Grading pipeline | Python 3.12, pydantic, OpenAI-compatible client, llama.cpp (Qwen2.5-Coder-7B) or Workers AI |
| Teacher app backend | TypeScript, Hono on Cloudflare Workers, D1, Queues, Durable Objects, R2, Analytics Engine, AI Gateway, Cron Triggers, Rate Limiting, Turnstile, Access |
| Grading Workers | Python Workers (FastAPI on Pyodide) and an isolated sandbox Worker |
| Front end | React 18 + Vite (`app-ui/`), Monaco editor; static assets served by the Worker |
| Original product app | FastAPI, SQLAlchemy, Postgres, React (`server/`, `frontend/`) |
| Tests | pytest, vitest with the Workers runtime, Testing Library |
| CI/CD | GitHub Actions, wrangler |

## Repository layout

```
src/grader/        Grading pipeline: sandbox, LLM checks, schemas, aggregation, feedback
prompts/           One narrowly scoped prompt per rubric dimension (+ ablation baselines)
experiments/       Consistency test, ablation, live re-measure over the dataset, metrics
data/              Pilot dataset source (problems.py), its generator (build_dataset.py), and bank_extra/ (50 bank-only problems)
configs/           Model and serving settings that affect determinism
app-worker/        Teacher app: TypeScript Worker (Hono, D1, Queues, Durable Objects, R2)
app-ui/            Teacher app UI: React + Vite, built to static files
worker/            Python grading Worker (+ the original single-question demo API)
sandbox-worker/    Isolated Cloudflare Worker that runs student code
server/, frontend/ Original product app: FastAPI + Postgres, React UI
deploy/            Single-VM deployment (Docker Compose + nginx + llama-server)
scripts/           Model server helper, bank seed generator, test-suite coverage checker, D1 backup and restore drill
tests/             pytest suite (grader, rules, Workers, prompts, migrations, golden regression, hostile sandbox submissions)
docs/              Architecture, roadmap, results, design specs, plans and ADRs
.github/workflows/ CI and deploy workflows
```

## Getting started

Prerequisites:
- Python 3.12
- Node.js 24 (the CI version) or any recent LTS
- An OpenAI-compatible LLM endpoint for the experiments. The default is llama.cpp's `llama-server`, but any
  endpoint that supports JSON-schema output works.
- For the original product app only: Docker, for the local Postgres.

### The grading pipeline and its tests

```bash
python3 -m venv .venv && source .venv/bin/activate
pip install -r requirements.txt -r requirements-dev.txt
python3 data/build_dataset.py      # generates data/dataset.json (not committed)
pytest                             # needs no LLM or database
```

### Start a model server

```bash
brew install llama.cpp
scripts/model_server.sh start      # serves Qwen2.5-Coder-7B-Instruct on :8080
```

`scripts/model_server.sh start --parallel 4` turns on batched serving, the setup used for the batched-consistency
experiment.

To use a hosted endpoint instead, set `LLM_API_KEY` and pass `--base_url` and `--model`. Example for Cloudflare
Workers AI:

```bash
export LLM_API_KEY=...             # read from the environment, never from CLI args
python3 experiments/consistency_test.py --sample_id P01_two_sum__S1_correct_clean --n 5 \
  --base_url https://api.cloudflare.com/client/v4/accounts/<ACCOUNT_ID>/ai/v1 \
  --model @cf/qwen/qwen2.5-coder-32b-instruct --seed 1   # Workers AI rejects seed 0
```

### The teacher app (Cloudflare)

```bash
cd app-worker && npm install
npm test && npm run typecheck      # vitest inside the Workers runtime, no Cloudflare login needed
cd ../app-ui && npm install
npm test && npm run build          # the Worker serves app-ui/dist as static assets
```

Running it against real Cloudflare resources (D1, queue, R2 bucket, Access, Turnstile) is described step by step in
[`app-worker/README.md`](app-worker/README.md).

### The original product app (Postgres)

```bash
docker compose up -d                          # Postgres 16 on :5433
alembic upgrade head                          # create the tables
uvicorn server.main:app --reload --port 8001  # API
cd frontend && npm install && npm run dev     # UI; proxies /api to :8001
```

`DATABASE_URL` defaults to `postgresql+psycopg://grading:grading@localhost:5433/grading`. This database is
separate from the research dataset; the pipeline itself has no database. `streamlit run app.py` starts a small
single-page demo of the pipeline alone.

## Running the experiments

```bash
# Grade one sample N times and report how many distinct scores appear
python3 experiments/consistency_test.py --sample_id P01_two_sum__S1_correct_clean --n 100

# Same, with overlapping requests to exercise server-side batching
python3 experiments/consistency_test.py --sample_id P01_two_sum__S1_correct_clean --n 100 \
  --concurrency 8 --tag batched

# Compare the three arms on the whole dataset
python3 experiments/ablation.py --arm all
```

Results are written to `results/` as JSON. That folder is gitignored. Sample ids follow the pattern
`P<nn>_<problem>__S<n>_<variant>`; see `data/problems.py`.

The dataset has 16 problems and 65 submissions. Each problem has a correct solution plus variants with injected
bugs, inefficiency or style issues. To add a problem, edit `data/problems.py` and rerun
`python3 data/build_dataset.py`; never edit the JSON by hand. The teacher app's question bank is generated from the
same file with `python3 scripts/export_bank_seed.py`.

## Testing and CI/CD

- **Tests.** `pytest` covers the grader, shared rules, the Python Workers, the prompts and the D1 migrations.
  `vitest` runs the TypeScript Worker inside the Workers runtime (real D1, Durable Objects and R2 bindings) and the
  React UI with Testing Library. Features were built test-first.
- **CI** ([`ci.yml`](.github/workflows/ci.yml)). Every pull request and push to `main` runs three parallel jobs:
  Python tests, Worker tests plus typecheck, UI tests plus build. The Python job starts with the golden regression
  tests: prompt snapshots and a replay of frozen submissions through the real pipeline with recorded model responses.
  They catch accidental prompt, weight and scoring-rule changes. They do not catch a change in the model's behaviour
  (see [`docs/golden-regression.md`](docs/golden-regression.md)).
- **Deploy** ([`deploy.yml`](.github/workflows/deploy.yml)). Every push to `main`, after the same checks, deploys
  the sandbox Worker, the Python grading Worker, applies D1 migrations, builds the UI and deploys the teacher app,
  then smoke-tests the live URLs. Deploys never overlap.

## Deployment

| Target | Stack | Cost | Runbook |
|---|---|---|---|
| **Teacher app on Cloudflare** | TypeScript Worker + D1 + Queues + Durable Objects + R2 + Analytics Engine + Access + Turnstile, calling the Python grading Worker | $0 (Workers Free) | [`app-worker/README.md`](app-worker/README.md) |
| Public demo on Cloudflare | Python Worker (FastAPI on Pyodide) + D1 + Workers AI + a separate sandbox Worker | $0 (Workers Free) | [`worker/README.md`](worker/README.md) |
| Single VM | Docker Compose: FastAPI, Postgres, nginx, a llama-server systemd unit | One GPU VM | [`deploy/README.md`](deploy/README.md) |

On Cloudflare, student code never runs next to the database. The sandbox Worker has no bindings and no public URL;
it receives only the code and the test inputs and returns only outputs. The grading Worker compares those outputs
with the expected answers, so hidden expected answers never enter the environment where student code runs. The
design and the risks accepted for the Free plan are in
[`docs/superpowers/specs/2026-11-17-cloudflare-deploy-design.md`](docs/superpowers/specs/2026-11-17-cloudflare-deploy-design.md).

## Limitations

- **Labels.** The efficiency and code-style labels come from a single rater, as described under
  [Results](#results). Validating against independent instructor grading is still open.
- **Consistency scope.** The consistency results were measured with llama.cpp at concurrency 8. The clean samples
  were run on both 7B and 1.5B models; the harder samples on 7B only. The results may not carry over to vLLM,
  larger batches or other models. The deployed apps use a 32B model on shared Cloudflare infrastructure, which is
  outside the sub-7B scope, and its determinism has only been spot-checked. The style-prompt change was measured on
  that 32B model with one call per sample.
- **Names are not identities.** A student is a name plus a link. A name can be used once per exam, so a classmate
  can take it first, and a different name always starts a fresh clock. Real per-student limits would need a
  teacher-issued roster or invitations.
- **Drafts and devices.** Typed code is kept as a draft in the student's browser only. Clearing storage or changing
  device loses it, and an attempt cannot be continued from another device.
- **Sandbox.** On Cloudflare student code runs with `exec()` in a separate Worker that has no bindings or secrets,
  but the isolate is reused between requests and the code can still make outbound requests and import `os` or
  `subprocess`. The threat model lists 22 attacks: 8 mitigated, 8 partly, 6 open. A hostile-submission suite of 85
  cases keeps 37 known gaps visible as expected failures
  ([`docs/sandbox-threat-model.md`](docs/sandbox-threat-model.md)). The VM path runs code in-process. Neither setup
  is hardened for untrusted, high-stakes exams.
- **Appeals are narrow.** A teacher can change a score only by deciding an appeal; there is no standalone regrade.
  The overturn rate on the developer page is a selection-biased, single-rater signal.
- **The canary history is short.** The daily determinism canary was deployed on 2026-11-27. Its first three runs
  (2026-11-28 to 2026-11-30) gave identical scores and fingerprints, which is three data points, not a long record. The
  style score change seen on 2026-11-27 came from two different input codes (331 vs 299 characters), not from nondeterminism.
- **Edge-case, efficiency and style checks.** One live run over all 65 samples on the deployed 32B model (2026-11-30,
  one call per sample, single-rater labels) found: `efficiency` matches the label on 56 of 62 judged samples (Spearman
  0.70), and part of the 6 misses is label noise. `edge_case_handling` penalises a bug that `correctness` already
  penalised in 28 of 62 samples, and 12 of the 33 samples that pass every test still lose edge-case points. `code_style`
  agrees with its labels on only 48% of samples (Spearman 0.19); the labels look wrong in some cases and the check is
  arguably too strict in others. Whether to separate edge-case from correctness is still undecided.
- **Free plan capacity.** Workers AI allows 10,000 Neurons a day and one graded question costs about 100, so the
  teacher app grades about 100 questions a day: roughly 20 students on a 5-question exam. A class of 30 would use 150%
  of the allowance, and the students past the limit end with failed questions and no score until the next reset at
  00:00 UTC. Queue operations, D1 writes and requests allow hundreds to thousands of students a day, so the AI
  allowance is the first limit. Measured on the live app on 2026-12-28 with no failed request: 50 web requests
  per second (p95 192 ms), 20 real grades at once (8 to 13 s each), and a class of 30 sitting one exam (150 questions,
  30 of them graded by AI, submit p95 1.2 s). Students first waited about 54 s for a score because the queue consumer
  ramps up slowly; after a fix the median was 26 s (20 AI answers instead of 30), and 2.4 s for a blank answer. See [`docs/load-test.md`](docs/load-test.md) and
  [ADR 0009](docs/adr/0009-free-plan-capacity-and-load-test.md) for the model, the runs and the fallback plan.
- **Free plan.** Everything runs on the Cloudflare Free plan, so daily request, query and operation caps apply, rate
  limit counts are per location and approximate, and the Access user cap was not confirmed from the docs. The apps are
  not hardened for high-stakes exams.
- **Not built yet.** A native .xlsx export, a single-problem authoring form in the UI, and import from CSV or Excel.
- **Similarity, coverage and difficulty checks are rough.** The similarity thresholds come from hand-made cases, not
  real exam data, and reordered statements hide a copy. Over the 66 bank problems the coverage checker scores 8 under
  0.8. For the 50 added problems the surviving mutants were reviewed and judged equivalent to the original, so the
  score is a lower bound; `P02_is_prime` (0.53) is the one weak suite left as it was. The live check-tests endpoint
  has not been timed on Cloudflare, and its mutation step may hit the Free plan CPU limit. The difficulty bands
  (easy 0.60 to 1.00, medium 0.30 to 0.75, hard 0.00 to 0.50) are working assumptions, and a class of 30 is a small
  sample.
- **Golden regression uses hand-written responses.** The recorded model responses in the replay set were written by
  hand, not captured from a model, because CI has no Workers AI token. A live run against the real model is
  designed but not built.

The thesis report has a fuller limitations section in Vietnamese
([`docs/report/latex/main.tex`](docs/report/latex/main.tex)).

## Status and roadmap

The research phases are finished. The teacher app is deployed with login, a problem catalog, exams with per-exam weights,
background grading, rate limiting, the audit log, appeals, teacher statistics, the developer page and AI Gateway.
Since then it gained CSV export, a similarity signal, bulk import, a test-suite check, an observed-difficulty page and
kill switches, and the bank grew to 66 problems. GitHub Actions deploys it on every push to `main`. Still open:
the design decision on edge-case versus correctness, an independent look at the `code_style` mismatches, timing the
test-suite check live, opening the CSV in a real Excel, and re-running the ablation, whose numbers predate the
zero-credit rule. The task-by-task history and open items
are in [`docs/roadmap.md`](docs/roadmap.md).

## Documentation

| Doc | Read it for |
|---|---|
| [`docs/architecture.md`](docs/architecture.md) | Why the design is hybrid and decomposed, with citations |
| [`docs/report/results.md`](docs/report/results.md) | Full experiment tables and caveats |
| [`docs/roadmap.md`](docs/roadmap.md) | Task-by-task history and open items |
| [`docs/adr/`](docs/adr/) | Decisions behind the metrics, canary, AI Gateway, kill switches, difficulty hint and golden files |
| [`docs/sandbox-threat-model.md`](docs/sandbox-threat-model.md) | Where student code runs, the 22-attack table and what is still open |
| [`docs/golden-regression.md`](docs/golden-regression.md) | What the CI regression tests catch and what they cannot |
| [`docs/similarity-check.md`](docs/similarity-check.md) | How the similarity signal works and its thresholds |
| [`docs/load-test.md`](docs/load-test.md) | Capacity model for the Free plan, local and live load runs, and what they do not show |
| [`docs/runbook.md`](docs/runbook.md) | Backup and restore, incident playbooks, kill switches |
| [`app-worker/README.md`](app-worker/README.md) | Teacher app runbook, API and known limits |
| [`docs/superpowers/specs/`](docs/superpowers/specs/) and [`plans/`](docs/superpowers/plans/) | Design documents and implementation plans |
| [`docs/TECHNICAL_OVERVIEW.md`](docs/TECHNICAL_OVERVIEW.md) | Engineering deep dive written for portfolio readers (also as PDF) |
| [`docs/productionization.md`](docs/productionization.md) | Ideas and backlog for turning the pipeline into a real product |
| [`data/script.md`](data/script.md) | Dataset schema, how labels were made, known limitations |
| [`worker/README.md`](worker/README.md) | Deploying and operating the Python grading Worker and the demo |

The repo also has a [`CLAUDE.md`](CLAUDE.md) and project slash commands in `.claude/commands/` (`/run-consistency`,
`/run-ablation`, `/add-problem`, `/report-section`) for working on it with Claude Code.

## License

[MIT](LICENSE) © 2026 Khang Nguyen
