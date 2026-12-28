#!/usr/bin/env node
// Capacity test of the LIVE Workers (design: docs/superpowers/specs/2026-12-28-live-capacity-test-design.md).
// It spends real quota: up to 4,400 requests and about 3,600 of the 10,000 daily Neurons. Get the owner's OK first.
//
//   node scripts/live_test.mjs --live               both parts
//   node scripts/live_test.mjs --live --only web    web load only, no AI (or: --only grade)
//
// Needs a logged-in wrangler (reads today's Neuron use). Writes results/live_test_<UTC time>.json.
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { checkBudget, judgeGrade, shouldStop, summarize } from "./live_test_lib.mjs";

const APP = "https://teacher-app.khangnguyen.workers.dev";
const GRADING = "https://grading.khangnguyen.workers.dev";
const WEB_LEVELS = [{ rps: 5, seconds: 40 }, { rps: 20, seconds: 60 }, { rps: 50, seconds: 60 }]; // 4,400 requests
const GRADE_LEVELS = [1, 5, 10, 20]; // 36 grades
const API = "https://api.cloudflare.com/client/v4";

const argv = process.argv.slice(2);
const only = argv.includes("--only") ? argv[argv.indexOf("--only") + 1] : "all";
if (!argv.includes("--live")) throw new Error("this hits the live app and spends quota: pass --live to confirm");
if (!["all", "web", "grade"].includes(only)) throw new Error("--only takes web or grade");

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const report = { started_at: new Date().toISOString(), web: [], grade: [], stopped: null, test_rows: null };

async function request(url, { method = "GET", body, timeoutMs }) {
  const t0 = performance.now();
  try {
    const res = await fetch(url, {
      method, signal: AbortSignal.timeout(timeoutMs),
      headers: body ? { "content-type": "application/json" } : {}, body: body && JSON.stringify(body),
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* an HTML page */ }
    return { status: res.status, json, ms: performance.now() - t0 };
  } catch (e) {
    return { status: 0, json: null, ms: performance.now() - t0, error: e.name === "TimeoutError" ? "timeout" : `network_${e.cause?.code ?? e.name}` };
  }
}

/** Neurons used since 00:00 UTC. Any failure throws, so an unreadable quota never looks like an unused one. */
async function neuronsToday() {
  const out = execFileSync("npx", ["--yes", "wrangler", "auth", "token"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], env: { ...process.env, WRANGLER_HIDE_BANNER: "true" } });
  const token = out.match(/[A-Za-z0-9._-]{40,}/g)?.at(-1);
  if (!token) throw new Error("no wrangler token: run `npx wrangler login`");
  const headers = { Authorization: `Bearer ${token}`, "content-type": "application/json" };
  const accounts = (await (await fetch(`${API}/accounts`, { headers })).json()).result;
  if (accounts?.length !== 1) throw new Error(`expected one Cloudflare account, got ${accounts?.length}`);
  const today = new Date().toISOString().slice(0, 10);
  const query = `{viewer{accounts(filter:{accountTag:"${accounts[0].id}"}){x:aiInferenceAdaptiveGroups(filter:{date:"${today}"},limit:100){sum{totalNeurons}}}}}`;
  const data = await (await fetch(`${API}/graphql`, { method: "POST", headers, body: JSON.stringify({ query }) })).json();
  if (data.errors || !data.data?.viewer?.accounts?.[0]) throw new Error(`cannot read Neuron use: ${JSON.stringify(data.errors)}`);
  return data.data.viewer.accounts[0].x.reduce((a, g) => a + g.sum.totalNeurons, 0);
}

// An unknown exam token costs one real D1 query and must answer 404, so it stands in for reading an exam.
const WEB_TARGETS = [
  { name: "page", url: `${APP}/`, expect: 200 },
  { name: "health", url: `${APP}/health`, expect: 200 },
  { name: "exam_read", url: `${APP}/api/exam/loadtest-unknown-token`, expect: 404 },
];

async function webLoad() {
  for (const { rps, seconds } of WEB_LEVELS) {
    const results = [], pending = [], t0 = performance.now();
    let stop = false;
    for (let i = 0; i < rps * seconds && !stop; i++) { // fixed send times: slow answers do not lower the load
      await sleep(Math.max(0, (i * 1000) / rps - (performance.now() - t0)));
      const target = WEB_TARGETS[i % WEB_TARGETS.length];
      pending.push(request(target.url, { timeoutMs: 15_000 }).then((r) => {
        results.push({ target: target.name, ok: r.status === target.expect, ms: r.ms, why: r.error ?? `http_${r.status}` });
        stop ||= shouldStop(results, 50);
      }));
    }
    const sentSeconds = (performance.now() - t0) / 1000;
    await Promise.all(pending);
    const level = {
      rps, sent_rps: +(pending.length / sentSeconds).toFixed(1), ...summarize(results),
      by_target: Object.fromEntries(WEB_TARGETS.map((t) => [t.name, summarize(results.filter((r) => r.target === t.name))])),
    };
    report.web.push(level);
    console.log("web", JSON.stringify(level));
    if (stop || shouldStop(results)) { report.stopped = `web load at ${rps} rps: error rate over 5%`; return false; }
  }
  return true;
}

const CODE = "def two_sum(nums, target):\n    seen = {}\n    for i, n in enumerate(nums):\n        complement = target - n\n        if complement in seen:\n            return [seen[complement], i]\n        seen[n] = i\n    return []";

async function setup(path, body) {
  const r = await request(GRADING + path, { method: "POST", body, timeoutMs: 60_000 });
  if (r.status !== 200) throw new Error(`${path} answered ${r.status || r.error}: ${JSON.stringify(r.json)}`);
  return r.json;
}

async function gradeLoad() {
  const problem = await setup("/api/teacher/problems", {
    statement: "LOADTEST Write a function two_sum(nums, target) that returns a list [i, j] (indices) such that nums[i] + nums[j] == target. Assume there is always exactly one answer, and you cannot use the same element twice.",
    func_name: "two_sum", param_names: ["nums", "target"], reference_solution: CODE,
    rubric: { correctness: 60, efficiency: 15, code_style: 15, edge_case_handling: 10 },
    test_cases: [
      { args: [[2, 7, 11, 15], 9], expected: [0, 1], is_public: true },
      { args: [[3, 2, 4], 6], expected: [1, 2] }, { args: [[3, 3], 6], expected: [0, 1] },
      { args: [[-1, -2, -3, -4], -7], expected: [2, 3] },
    ],
  });
  report.test_rows = { database: "grading", problem_id: problem.id };
  const exam = await setup("/api/teacher/exams", { problem_id: problem.id });
  for (const n of GRADE_LEVELS) {
    const t0 = performance.now();
    const results = await Promise.all(Array.from({ length: n }, async (_, i) => {
      const r = await request(`${GRADING}/api/exam/${exam.student_token}/submit`, { method: "POST", timeoutMs: 180_000, body: { student_name: `LOADTEST ${n}-${i}`, code: CODE } });
      const verdict = r.error ? { ok: false, why: r.error } : judgeGrade(r.status, r.json);
      return { ...verdict, ms: r.ms, score: r.json?.final_score_0_to_100 ?? null, sub_scores: r.json?.sub_scores_0_to_1 ?? null };
    }));
    const level = { at_once: n, wall_ms: Math.round(performance.now() - t0), ...summarize(results), scores: results.map((r) => r.score), distinct_results: new Set(results.filter((r) => r.sub_scores).map((r) => JSON.stringify(r.sub_scores))).size };
    report.grade.push(level);
    console.log("grade", JSON.stringify(level));
    if (shouldStop(results)) { report.stopped = `${n} submissions at once: error rate over 5%`; return; }
    await sleep(5_000);
  }
}

try {
  if (only !== "web") {
    const used = await neuronsToday();
    report.budget = { used_before: used, ...checkBudget(used, GRADE_LEVELS.reduce((a, b) => a + b, 0)) };
    console.log("budget", JSON.stringify(report.budget));
  }
  for (const url of [`${APP}/health`, `${GRADING}/`]) {
    const r = await request(url, { timeoutMs: 20_000 });
    if (r.status !== 200) throw new Error(`${url} is not healthy before the test: ${r.status || r.error}`);
  }
  const webOk = only === "grade" || (await webLoad());
  if (webOk && only !== "web") await gradeLoad();
} catch (e) {
  report.stopped = String(e.message ?? e);
  process.exitCode = 1;
} finally {
  report.finished_at = new Date().toISOString();
  const out = join(root, "results", `live_test_${report.started_at.replace(/[:.]/g, "-")}.json`);
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, JSON.stringify(report, null, 2));
  console.log(report.stopped ? `STOPPED: ${report.stopped}` : "finished every level", `\n${out}`);
}
