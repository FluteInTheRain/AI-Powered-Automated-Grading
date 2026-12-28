#!/usr/bin/env node
// One class sits an exam on the LIVE teacher-app: start, submit together, poll as the exam page does, wait for scores.
// Every student answers ONE of the 5 questions for real and leaves 4 blank (blank answers use no AI and skip the queue), so 30 students
// cost 30 real grades (about 3,500 Neurons).
//
//   LOADTEST_KEY=... node scripts/live_exam_test.mjs --live              (--real 20: only 20 students answer a question)
//   LOADTEST_KEY=... node scripts/live_exam_test.mjs --base http://127.0.0.1:8799 --persist-to DIR   (local rehearsal)
//
// The key must equal the LOADTEST_KEY secret of the Worker (app-worker/src/loadtest_key.ts): set it before, delete it after.
// Rows stay in D1 for good (submissions are append-only). They sit under a separate "loadtest" teacher, and the exam
// closes by itself after 30 minutes. Writes results/live_exam_<UTC time>.json.
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { summarize } from "./live_test_lib.mjs";

const LIVE = "https://teacher-app.khangnguyen.workers.dev";
const STUDENTS = 30, QUESTIONS = 5, START_MS = 20_000, SUBMIT_MS = 5_000, POLL_MS = 2_000, GIVE_UP_MS = 300_000;
const argv = process.argv.slice(2);
const opt = (name) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined);
const live = argv.includes("--live");
const base = live ? LIVE : opt("--base");
if (!base) throw new Error("pass --live, or --base with a localhost URL");
if (!live && !["localhost", "127.0.0.1"].includes(new URL(base).hostname)) throw new Error("--base takes localhost only");
if (!live && !opt("--persist-to")) throw new Error("--base needs --persist-to");
const key = process.env.LOADTEST_KEY;
if (!key || key.length < 32) throw new Error("set LOADTEST_KEY (32 characters or more)");

// Fewer real answers when little of the daily AI allowance is left; the other students hand in a blank exam.
const REAL = Number(opt("--real") ?? STUDENTS);
if (!Number.isInteger(REAL) || REAL < 1 || REAL > STUDENTS) throw new Error(`--real takes 1 to ${STUDENTS}`);

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms)));
const id = () => randomBytes(16).toString("hex");
const d1 = (sql) => JSON.parse(execFileSync("npx", ["--yes", "wrangler", "d1", "execute", "teacher-app",
  ...(live ? ["--remote"] : ["--local", "--persist-to", resolve(opt("--persist-to"))]), "--json", "--command", sql],
{ cwd: join(root, "app-worker"), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, WRANGLER_HIDE_BANNER: "true" } }))[0].results;

async function call(method, path, body, headers = {}) {
  const t0 = performance.now();
  try {
    const res = await fetch(base + path, { method, signal: AbortSignal.timeout(30_000), headers: { "content-type": "application/json", ...headers }, body: body && JSON.stringify(body) });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* not json */ }
    return { status: res.status, json, ms: performance.now() - t0, why: `http_${res.status}` };
  } catch (e) {
    return { status: 0, json: null, ms: performance.now() - t0, why: e.name === "TimeoutError" ? "timeout" : "network" };
  }
}

const report = { started_at: new Date().toISOString(), base, students: STUDENTS, real_answers_planned: REAL, questions: QUESTIONS };
const bank = d1(`SELECT id, reference_solution FROM problems WHERE visibility = 'system' ORDER BY id LIMIT ${QUESTIONS}`);
if (bank.length !== QUESTIONS) throw new Error(`the bank has ${bank.length} problems, need ${QUESTIONS}`);

const examId = id(), token = randomBytes(24).toString("base64url"), now = new Date();
const title = `LOADTEST ${now.toISOString()}`, closes = new Date(now.getTime() + 30 * 60_000).toISOString();
// Values are generated here or come from the bank, never from user input.
d1(`INSERT OR IGNORE INTO teachers (id, email, created_at) VALUES ('loadtest', 'loadtest@example.invalid', '${now.toISOString()}');
INSERT INTO exams (id, teacher_id, title, student_token, deadline, time_limit_seconds, created_at) VALUES ('${examId}', 'loadtest', '${title}', '${token}', '${closes}', 1800, '${now.toISOString()}');
INSERT INTO exam_questions (exam_id, problem_id, position, weight) VALUES ${bank.map((p, i) => `('${examId}', '${p.id}', ${i}, 1)`).join(", ")};`);
report.exam_id = examId;

const starts = [], submits = [], polls = [], graded = { real: [], blank: [] };
const t0 = performance.now(), at = () => performance.now() - t0;
const submitFrom = START_MS + 5_000;

async function student(i) {
  await sleep((i * START_MS) / STUDENTS);
  const s = await call("POST", `/api/exam/${token}/attempts`, { student_name: `LOADTEST ${i}` }, { "X-Loadtest-Key": key });
  starts.push({ ok: s.status === 200, ms: s.ms, why: s.why });
  if (s.status !== 200) return;
  const path = `/api/exam/${token}/attempts/${s.json.attempt_id}`;
  const real = i < REAL ? bank[i % QUESTIONS] : null;
  await sleep(submitFrom + Math.random() * SUBMIT_MS - at());
  const r = await call("POST", `${path}/submit`, { answers: real ? { [real.id]: real.reference_solution } : {} });
  submits.push({ ok: r.status === 202, ms: r.ms, why: r.why });
  if (r.status !== 202) return;
  const accepted = at();
  await Promise.all(bank.map(async (p) => {
    const kind = p.id === real?.id ? "real" : "blank";
    for (;;) {
      await sleep(POLL_MS);
      const q = await call("GET", `${path}/questions/${encodeURIComponent(p.id)}/status`);
      polls.push({ ok: q.status === 200, ms: q.ms, why: q.why, at: at() });
      const ms = at() - accepted, state = q.json?.status;
      if (state === "done") {
        const ok = kind === "blank" ? q.json.score === 0 : q.json.tests?.passed === q.json.tests?.total && !!q.json.feedback;
        graded[kind].push({ ok, ms, why: ok ? "" : "wrong_or_incomplete_result", problem: p.id, score: q.json.score });
        return;
      }
      if (state === "failed" || ms > GIVE_UP_MS) {
        graded[kind].push({ ok: false, ms, why: state === "failed" ? "grading_failed" : "gave_up", problem: p.id, score: null });
        return;
      }
    }
  }));
}
await Promise.all(Array.from({ length: STUDENTS }, (_, i) => student(i)));

const perSecond = {};
for (const p of polls) perSecond[Math.floor(p.at / 1000)] = (perSecond[Math.floor(p.at / 1000)] ?? 0) + 1;
report.start = summarize(starts);
report.submit = summarize(submits);
report.poll = { ...summarize(polls), peak_per_second: Math.max(0, ...Object.values(perSecond)) };
report.real_answers = summarize(graded.real);
report.blank_answers = summarize(graded.blank);
report.scores = Object.fromEntries(bank.map((b) => [b.id, [...new Set(graded.real.filter((g) => g.problem === b.id).map((g) => g.score))]]));
report.jobs = d1(`SELECT j.status, count(*) AS n, sum(j.attempts) AS deliveries FROM grading_jobs j JOIN submissions s ON s.id = j.submission_id JOIN attempts a ON a.id = s.attempt_id WHERE a.exam_id = '${examId}' GROUP BY j.status`);
report.total_s = Math.round(at() / 1000);
const out = join(root, "results", `live_exam_${report.started_at.replace(/[:.]/g, "-")}.json`);
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 1), `\n${out}`);
const bad = [report.start, report.submit, report.real_answers, report.blank_answers].some((s) => s.failed > 0);
process.exitCode = bad || graded.real.length + graded.blank.length !== STUDENTS * QUESTIONS ? 1 : 0;
