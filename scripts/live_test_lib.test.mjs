// node --test scripts/live_test_lib.test.mjs
import assert from "node:assert/strict";
import { test } from "node:test";
import { checkBudget, judgeGrade, percentile, shouldStop, summarize } from "./live_test_lib.mjs";

const r = (ok, ms = 1, why = "x") => ({ ok, ms, why });

test("percentile uses the nearest rank", () => {
  const v = [5, 1, 4, 2, 3];
  assert.equal(percentile(v, 50), 3);
  assert.equal(percentile(v, 95), 5);
  assert.equal(percentile([], 50), null);
});
test("failed requests count as errors but not in latency", () => {
  const s = summarize([r(true, 10), r(false, 9999, "http_502")]);
  assert.equal(s.max_ms, 10);
  assert.equal(s.error_rate, 0.5);
  assert.deepEqual(s.reasons, { http_502: 1 });
});
test("stops above 5% errors, not at 5%, and not before enough samples", () => {
  const mix = (bad, good) => [...Array(bad).fill(r(false)), ...Array(good).fill(r(true))];
  assert.equal(shouldStop(mix(1, 19)), false);
  assert.equal(shouldStop(mix(2, 18)), true);
  assert.equal(shouldStop(mix(1, 0), 50), false);
});
test("budget refuses when unknown or too small", () => {
  assert.throws(() => checkBudget(undefined, 1), /unknown/);
  assert.throws(() => checkBudget(9_900, 1), /only 100/);
  assert.equal(checkBudget(100, 36).left, 9_900);
});
test("a 200 without feedback or without a sandbox run is a failure", () => {
  const good = { final_score_0_to_100: 0, execution_result: { status: "ran" }, feedback: { summary: "s" } };
  assert.equal(judgeGrade(200, good).ok, true);
  assert.equal(judgeGrade(200, { ...good, feedback: null }).why, "no_feedback");
  assert.equal(judgeGrade(200, { ...good, execution_result: { status: "error" } }).why, "sandbox_not_ran");
  assert.equal(judgeGrade(200, null).why, "no_score");
  assert.equal(judgeGrade(502, good).why, "http_502");
});
