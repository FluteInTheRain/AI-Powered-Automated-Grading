// Pure helpers of scripts/live_test.mjs, kept apart so they can be tested without any network.
export const MAX_ERROR_RATE = 0.05;
export const NEURONS_PER_GRADE = 105; // 93 to 102 measured in worker/README.md, rounded up
export const DAILY_NEURONS = 10_000;

/** Nearest-rank percentile; null for an empty list. */
export function percentile(values, p) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil((p / 100) * sorted.length) - 1)];
}

/** results: [{ok, ms, why}] -> counts, error rate, and latency of the successful ones only. */
export function summarize(results) {
  const ok = results.filter((r) => r.ok).map((r) => r.ms);
  const reasons = {};
  for (const r of results) if (!r.ok) reasons[r.why] = (reasons[r.why] ?? 0) + 1;
  const round = (v) => (v === null ? null : Math.round(v));
  return {
    n: results.length, failed: results.length - ok.length,
    error_rate: results.length ? (results.length - ok.length) / results.length : 0,
    p50_ms: round(percentile(ok, 50)), p95_ms: round(percentile(ok, 95)), max_ms: round(percentile(ok, 100)), reasons,
  };
}

export const shouldStop = (results, minSamples = 1) =>
  results.length >= minSamples && summarize(results).error_rate > MAX_ERROR_RATE;

/** Throws unless today's remaining allowance covers the planned grades. An unknown use is a refusal, not a zero. */
export function checkBudget(usedToday, grades) {
  if (!Number.isFinite(usedToday)) throw new Error("today's Neuron use is unknown, refusing to run");
  const need = grades * NEURONS_PER_GRADE;
  const left = DAILY_NEURONS - usedToday;
  if (need > left) throw new Error(`needs about ${need} Neurons but only ${Math.round(left)} are left today`);
  return { need, left };
}

/** A 200 is not enough: the app returns 200 with feedback null when the feedback call failed. */
export function judgeGrade(status, body) {
  if (status !== 200) return { ok: false, why: `http_${status}` };
  if (typeof body?.final_score_0_to_100 !== "number") return { ok: false, why: "no_score" };
  if (body.execution_result?.status !== "ran") return { ok: false, why: "sandbox_not_ran" };
  if (!body.feedback) return { ok: false, why: "no_feedback" };
  return { ok: true };
}
