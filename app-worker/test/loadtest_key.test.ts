import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { hasLoadTestKey } from "../src/loadtest_key";
import { client, fakeGrader, jsonRes } from "./helpers";

const KEY = "k".repeat(40);

describe("hasLoadTestKey", () => {
  it("needs the secret, the same key and a LOADTEST exam", async () => {
    expect(await hasLoadTestKey({ LOADTEST_KEY: KEY }, KEY, "LOADTEST run 1")).toBe(true);
    expect(await hasLoadTestKey({ LOADTEST_KEY: KEY }, KEY + "x", "LOADTEST run 1")).toBe(false);
    expect(await hasLoadTestKey({ LOADTEST_KEY: KEY }, undefined, "LOADTEST run 1")).toBe(false);
    expect(await hasLoadTestKey({ LOADTEST_KEY: KEY }, KEY, "Midterm")).toBe(false);
    expect(await hasLoadTestKey({ LOADTEST_KEY: KEY }, KEY, "My LOADTEST exam")).toBe(false);
  });
  it("is off without a secret, and with an empty or short one", async () => {
    expect(await hasLoadTestKey({}, KEY, "LOADTEST run 1")).toBe(false);
    expect(await hasLoadTestKey({ LOADTEST_KEY: "" }, "", "LOADTEST run 1")).toBe(false);
    expect(await hasLoadTestKey({ LOADTEST_KEY: "short" }, "short", "LOADTEST run 1")).toBe(false);
  });
});

describe("attempt start with a load test key", () => {
  beforeAll(async () => {
    await env.DB.prepare(
      "INSERT OR IGNORE INTO problems (id, owner_teacher_id, visibility, statement, func_name, param_names, rubric," +
        " reference_solution, test_cases, starter_code, created_at) VALUES ('bank:lt', NULL, 'system', 'S', 'f','[\"x\"]','{\"correctness\":100}','R','[]','def f(x): pass','2026-01-01T00:00:00Z')",
    ).run();
  });
  const call = client(fakeGrader(() => jsonRes({})).binding, undefined, undefined, { turnstile: async () => false, LOADTEST_KEY: KEY });
  const start = async (title: string, name: string, headers?: Record<string, string>) => {
    const exam = await call("POST", "/api/teacher/exams", { as: "lt@x.com", body: { title, questions: [{ problem_id: "bank:lt", weight: 1 }] } });
    return (await call("POST", `/api/exam/${exam.json.student_token}/attempts`, { body: { student_name: name }, headers })).status;
  };
  it("skips Turnstile only on a LOADTEST exam and only with the key", async () => {
    expect(await start("LOADTEST a", "A", { "X-Loadtest-Key": KEY })).toBe(200);
    expect(await start("LOADTEST a", "B", { "X-Loadtest-Key": "wrong" })).toBe(400);
    expect(await start("LOADTEST a", "C")).toBe(400);
    expect(await start("Midterm", "D", { "X-Loadtest-Key": KEY })).toBe(400);
  });
});
