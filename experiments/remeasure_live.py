# -*- coding: utf-8 -*-
"""Re-measures the live grading pipeline (Cloudflare Workers AI) over the whole
pilot dataset, once per sample, and compares each check with the dataset label.

Answers the two open roadmap items: does the efficiency fix hold beyond one
submission, and how often does the edge-case check disagree with the label.
Labels for efficiency/code_style are single-rater (see data/script.md), so
agreement here is a pipeline sanity check, not agreement with human graders.

Usage (token via env, never CLI args):
    LLM_API_KEY=... python3 experiments/remeasure_live.py --account_id <ID>
"""
from __future__ import annotations

import argparse
import json
import sys
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "src"))
sys.path.insert(0, str(ROOT / "data"))

from grader.llm_client import LLMClient
from grader.pipeline import grade
from metrics import spearman_agreement
from problems import PROBLEMS

CHECKS = ("efficiency", "code_style", "edge_case_handling")


def build_sample(row: dict) -> dict:
    """dataset.json carries labels only; func_name/test_cases come from problems.py."""
    pid, sub = row["sample_id"].rsplit("__", 1)
    problem = next(p for p in PROBLEMS if p["id"] == pid)
    return {
        "sample_id": row["sample_id"],
        "statement": row["statement"],
        "func_name": problem["func_name"],
        "test_cases": problem["test_cases"],
        "rubric": row["rubric"],
        "submission_code": row["submission_code"],
    }


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--account_id", required=True)
    ap.add_argument("--model", default="@cf/qwen/qwen2.5-coder-32b-instruct")
    ap.add_argument("--concurrency", type=int, default=4)
    ap.add_argument("--seed", type=int, default=1, help="Workers AI rejects seed < 1")
    ap.add_argument("--limit", type=int, default=0, help="first N samples only (smoke test)")
    ap.add_argument("--tag", default="")
    args = ap.parse_args()

    dataset = json.loads((ROOT / "data" / "dataset.json").read_text(encoding="utf-8"))
    if args.limit:
        dataset = dataset[: args.limit]
    client = LLMClient(
        base_url=f"https://api.cloudflare.com/client/v4/accounts/{args.account_id}/ai/v1",
        model=args.model, seed=args.seed,
    )

    def run(row):
        try:
            res = grade(build_sample(row), client)
            return {"sample_id": row["sample_id"], "ok": True, "live": res, "label": row}
        except Exception as e:  # recorded, never hidden: counted as n_failed below
            return {"sample_id": row["sample_id"], "ok": False, "error": f"{type(e).__name__}: {e}"}

    with ThreadPoolExecutor(max_workers=args.concurrency) as pool:
        rows = list(pool.map(run, dataset))

    ok = [r for r in rows if r["ok"]]
    report = {"model": args.model, "seed": args.seed, "n_samples": len(dataset),
              "n_failed": len(rows) - len(ok),
              "failures": [{k: r[k] for k in ("sample_id", "error")} for r in rows if not r["ok"]]}
    # Samples with zero pass rate skip the LLM checks (all dimensions 0), so
    # per-check agreement is only meaningful on samples the LLM actually judged.
    judged = [r for r in ok if r["live"]["check_details"] is not None]
    report["n_llm_judged"] = len(judged)
    for c in CHECKS:
        pairs = [(r["live"]["sub_scores_0_to_1"][c], r["label"]["sub_scores_0_to_1"][c]) for r in judged]
        report[c] = {
            "exact_agreement": sum(abs(p - l) < 1e-9 for p, l in pairs) / len(pairs) if pairs else None,
            "mismatches": [
                {"sample_id": r["sample_id"], "live": r["live"]["sub_scores_0_to_1"][c],
                 "label": r["label"]["sub_scores_0_to_1"][c]}
                for r in judged
                if abs(r["live"]["sub_scores_0_to_1"][c] - r["label"]["sub_scores_0_to_1"][c]) >= 1e-9
            ],
        }
    report["final_score_spearman_all_ok"] = spearman_agreement(
        [r["live"]["final_score_0_to_100"] for r in ok], [r["label"]["final_score_0_to_100"] for r in ok]
    ) if len(ok) > 2 else None
    # Overlap evidence: cases where correctness < 1 AND edge_case < 1 (one bug penalised twice).
    report["double_penalty_samples"] = [
        r["sample_id"] for r in judged
        if r["live"]["sub_scores_0_to_1"]["correctness"] < 1 and r["live"]["sub_scores_0_to_1"]["edge_case_handling"] < 1
    ]
    report["raw"] = [{"sample_id": r["sample_id"], "sub_scores": r["live"]["sub_scores_0_to_1"],
                      "final": r["live"]["final_score_0_to_100"], "check_details": r["live"]["check_details"]}
                     for r in ok]

    out = ROOT / "results" / f"remeasure_live{'_' + args.tag if args.tag else ''}.json"
    out.parent.mkdir(exist_ok=True)
    out.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    brief = {k: v for k, v in report.items() if k not in ("raw",)}
    print(json.dumps(brief, ensure_ascii=False, indent=2, default=str)[:4000])
    print(f"Written to {out}")


if __name__ == "__main__":
    main()
