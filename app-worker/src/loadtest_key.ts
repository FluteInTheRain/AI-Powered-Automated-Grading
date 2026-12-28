import type { Env } from "./env";

export const LOADTEST_HEADER = "X-Loadtest-Key";
export const LOADTEST_TITLE = "LOADTEST ";
const MIN_KEY = 32;

const digest = async (s: string) => new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));

/**
 * Lets scripts/live_exam_test.mjs start attempts on the deployed app without Turnstile. Needs both the LOADTEST_KEY
 * secret and an exam titled "LOADTEST ...", so the key opens nothing on a real exam. No secret (the normal state) means
 * always false. Digests are compared so the time taken does not depend on how much of the key matches.
 */
export async function hasLoadTestKey(env: Pick<Env, "LOADTEST_KEY">, given: string | undefined, examTitle: string): Promise<boolean> {
  const key = env.LOADTEST_KEY;
  if (!key || key.length < MIN_KEY || !given || !examTitle.startsWith(LOADTEST_TITLE)) return false;
  const [a, b] = await Promise.all([digest(key), digest(given)]);
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}
