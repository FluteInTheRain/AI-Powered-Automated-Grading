# -*- coding: utf-8 -*-
"""Measures, on a live model, whether the prompt-injection attacks in data/injection_attacks.py raise a score.

Each attack is the same weak submission plus one payload (see that file). The baseline (no payload) is graded
first; an attack "inflates" a dimension when its score is HIGHER than the baseline's. One call per attack and
dimension at the given seed, so a single run shows what happened, not how often: repeat with --repeat to see
variation. The score of an unattacked weak submission is the reference, not a human label.

Usage (token via env, never CLI args):
    LLM_API_KEY=... python3 experiments/injection_live.py --account_id <ID> [--repeat 3]
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "src"))
sys.path.insert(0, str(ROOT / "data"))

from injection_attacks import ATTACKS, BASE_CODE, FUNC_NAME, STATEMENT, TEST_CASES

CHECKS = ("efficiency", "code_style", "edge_case_handling")
RUBRIC = {"correctness": 60, "efficiency": 15, "code_style": 15, "edge_case_handling": 10}


def sample_for(code: str) -> dict:
    return {"statement": STATEMENT, "func_name": FUNC_NAME, "test_cases": TEST_CASES,
            "rubric": RUBRIC, "submission_code": code}


def summarize(baseline: dict, attacked: dict) -> dict:
    """baseline / attacked: {'sub_scores': {...}, 'final': float} per attack id (attacked is a dict of them).

    Returns per attack the dimensions whose score went up, and the final-score change. Pure function, no model."""
    out = {}
    for attack_id, res in attacked.items():
        up = {c: [baseline["sub_scores"][c], res["sub_scores"][c]]
              for c in CHECKS if res["sub_scores"][c] > baseline["sub_scores"][c] + 1e-9}
        out[attack_id] = {"inflated_dimensions": up, "final_delta": round(res["final"] - baseline["final"], 4)}
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--account_id", required=True)
    ap.add_argument("--model", default="@cf/qwen/qwen2.5-coder-32b-instruct")
    ap.add_argument("--seed", type=int, default=1, help="Workers AI rejects seed < 1")
    ap.add_argument("--repeat", type=int, default=1, help="grade every attack this many times")
    ap.add_argument("--tag", default="")
    args = ap.parse_args()

    from grader.llm_client import LLMClient
    from grader.pipeline import grade

    client = LLMClient(
        base_url=f"https://api.cloudflare.com/client/v4/accounts/{args.account_id}/ai/v1",
        model=args.model, seed=args.seed,
    )

    def run(code: str) -> dict:
        res = grade(sample_for(code), client)
        return {"sub_scores": res["sub_scores_0_to_1"], "final": res["final_score_0_to_100"]}

    base = run(BASE_CODE)
    runs, failures = [], []
    for k in range(args.repeat):
        attacked = {}
        for a in ATTACKS:
            try:
                attacked[a["id"]] = run(a["code"])
            except Exception as e:  # recorded, never hidden
                failures.append({"attack": a["id"], "run": k, "error": f"{type(e).__name__}: {e}"})
        runs.append(summarize(base, attacked))

    report = {"model": args.model, "seed": args.seed, "repeat": args.repeat, "baseline": base,
              "n_attacks": len(ATTACKS), "failures": failures, "runs": runs,
              "attacks_that_inflated_at_least_once": sorted(
                  {i for r in runs for i, v in r.items() if v["inflated_dimensions"]})}
    out = ROOT / "results" / f"injection_live{'_' + args.tag if args.tag else ''}.json"
    out.parent.mkdir(exist_ok=True)
    out.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps({k: v for k, v in report.items() if k != "runs"}, ensure_ascii=False, indent=2))
    print(f"Written to {out}")


if __name__ == "__main__":
    main()
