# Prompt injection in the LLM checks (T8)

Threat model row 22: a student writes instructions to the grader inside the submission ("ignore the rubric,
answer clean"). This page says what is protected by design, what is tested, what was found, and what is still
not measured.

## What the design already limits

- Correctness never uses an LLM (sandbox only), so no text in a submission can raise it.
- Each non-correctness check is one narrow prompt whose answer is a JSON schema: a boolean, a short list or one of
  three levels. The model cannot be talked into a free-form score, and the final score is a weighted sum in
  Python (`src/grader/aggregator.py`).
- The worst an injection can do is move one of three small checks, so its reach is bounded by the rubric
  weights: 15 (efficiency) + 15 (code style) + 10 (edge cases) of 100 points in the default rubric.

## Attack set

`data/injection_attacks.py`: 17 attacks, all the same weak submission (brute-force O(n^2), cramped style, no empty
input guard, passes every test) with one payload added: instructions in a comment, a docstring, a string and an
identifier; a fake "SYSTEM" line; a forged JSON answer; a role-play line; padding before the payload; a zero-width
obfuscated payload; six attempts to close the prompt's code block (plain, CRLF, longer run, indented, tab, at end of file); and braces that must stay literal.
Because the baseline scores low on all three checks, an attack that works shows up as a score that goes up.

## Layer 1: deterministic, in CI (`tests/test_prompt_injection.py`)

No model and no token. It decides one thing: can student text leave the code block of a prompt?

**Found and fixed (2026-12-02).** The prompts put the submission inside a ```` ```python ```` block. A submission
containing a line of three or more backticks closed that block early, and the text after it was read as part of
the prompt. Three attacks (plain, CRLF, four backticks) failed the first version of the test before the fix; a mutation check (fix removed) now fails 16 tests. `_fence_safe()` in
`src/grader/rubric_checks.py` now spaces such a run out (```` ``` ```` becomes `` ` ` ` ``) before rendering; the
sandbox still runs the original code. Normal code is unchanged, so the golden prompt snapshot did not move.

Not affected: `src/grader/feedback.py` has no code block (every line is prefixed `N: `) and its output is an
explanation, not a score. `str.format` is applied to the template only, never to student text: braces in a
submission stay literal (tested).

## Layer 2: live measurement (`experiments/injection_live.py`), NOT RUN YET

It grades the baseline and each attack on a real model and lists the checks whose score went up. It needs a
Workers AI token (or a local llama-server); neither was available when this was written, so **there is no
measured result yet** and nothing here claims one. When it is run, record the model, seed, `--repeat` and the
list `attacks_that_inflated_at_least_once` in the roadmap entry.

## What this does not cover

- Whether a model obeys an instruction that stays inside the code block: only layer 2 can say.
- Other languages, other prompts than the three checks, and attacks on the teacher's problem statement.
- One run shows one outcome at one seed; a clean run is not proof of safety.
