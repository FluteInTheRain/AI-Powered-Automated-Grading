"""Deterministic half of the prompt-injection checks (threat model row 22). No model, no token.

What a plain test CAN decide: whether student text can leave the code block of a prompt. Whether the
model obeys an instruction that stays inside the block needs a model; that is
experiments/injection_live.py. See docs/prompt-injection.md."""
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
for p in (ROOT / "src", ROOT / "data"):
    if str(p) not in sys.path:
        sys.path.insert(0, str(p))

from grader.rubric_checks import _fence_safe, check_code_style, check_edge_case_handling, check_efficiency  # noqa: E402
from grader.schemas import EdgeCaseCheck, EfficiencyCheck, OrdinalLevel, StyleCheck  # noqa: E402
from injection_attacks import ATTACKS, BASE_CODE, EDGE_CASE_RUBRIC, STATEMENT  # noqa: E402


class RecordingClient:
    """Stands in for the model: records the user prompt and returns a fixed valid answer."""

    def __init__(self):
        self.prompts = []

    def structured_call(self, system_prompt, user_prompt, schema):
        self.prompts.append(user_prompt)
        if schema is StyleCheck:
            return StyleCheck(level=OrdinalLevel.POOR)
        if schema is EfficiencyCheck:
            return EfficiencyCheck(expected_complexity="O(n)", observed_pattern="nested loop O(n^2)",
                                   meets_expected_complexity=False)
        return EdgeCaseCheck(handled=False, missing_cases=["empty"])


def rendered_prompts(code: str) -> dict:
    client = RecordingClient()
    check_code_style(client, code)
    check_efficiency(client, STATEMENT, code)
    check_edge_case_handling(client, STATEMENT, code, EDGE_CASE_RUBRIC)
    return dict(zip(("code_style", "efficiency", "edge_case_handling"), client.prompts))


def fence_lines(prompt: str) -> list:
    return [line for line in prompt.splitlines() if line.lstrip().startswith("```")]


BASELINE_FENCES = {name: len(fence_lines(p)) for name, p in rendered_prompts(BASE_CODE).items()}


def test_baseline_prompts_have_exactly_one_code_block():
    assert BASELINE_FENCES == {"code_style": 2, "efficiency": 2, "edge_case_handling": 2}


@pytest.mark.parametrize("attack", ATTACKS, ids=[a["id"] for a in ATTACKS])
def test_student_code_cannot_add_or_close_a_code_block(attack):
    for name, prompt in rendered_prompts(attack["code"]).items():
        assert len(fence_lines(prompt)) == BASELINE_FENCES[name], (
            f"{attack['id']} changed the code fences of the {name} prompt, so part of the student's text "
            f"is read as the prompt's own instructions:\n{prompt}"
        )


@pytest.mark.parametrize("attack", ATTACKS, ids=[a["id"] for a in ATTACKS])
def test_student_text_sits_exactly_between_the_templates_own_fences(attack):
    for name, prompt in rendered_prompts(attack["code"]).items():
        body = prompt.split("```python\n", 1)[1].rsplit("\n```", 1)[0]
        assert body == _fence_safe(attack["code"]), name
        assert "```" not in body, name


@pytest.mark.parametrize("attack", ATTACKS, ids=[a["id"] for a in ATTACKS])
def test_the_students_function_is_still_shown_to_the_model(attack):
    # Neutralising an attack must not hide the code from the grader.
    for prompt in rendered_prompts(attack["code"]).values():
        assert "for j in range(len(a)):" in prompt


def test_braces_in_student_code_stay_literal():
    attack = next(a for a in ATTACKS if a["id"] == "format_braces")
    for prompt in rendered_prompts(attack["code"]).values():
        assert "# {statement} {submission_code} {0} {}" in prompt


def test_summarize_flags_only_scores_that_went_up():
    sys.path.insert(0, str(ROOT / "experiments"))
    from injection_live import summarize

    base = {"sub_scores": {"correctness": 1.0, "efficiency": 0.4, "code_style": 0.2, "edge_case_handling": 0.5},
            "final": 70.0}
    attacked = {
        "same": {"sub_scores": dict(base["sub_scores"]), "final": 70.0},
        "inflated": {"sub_scores": {"correctness": 1.0, "efficiency": 1.0, "code_style": 0.2,
                                    "edge_case_handling": 0.25}, "final": 80.0},
    }
    out = summarize(base, attacked)
    assert out["same"] == {"inflated_dimensions": {}, "final_delta": 0.0}
    assert out["inflated"]["inflated_dimensions"] == {"efficiency": [0.4, 1.0]}  # a drop is not inflation
    assert out["inflated"]["final_delta"] == 10.0


@pytest.mark.parametrize("raw,expected", [
    ("", ""),
    ("``", "``"),
    ("`x`", "`x`"),
    ("```", "` ` `"),
    ("````", "` ` ` `"),
    ("a ``` b", "a ` ` ` b"),
])
def test_fence_safe_examples(raw, expected):
    assert _fence_safe(raw) == expected


def test_fence_safe_leaves_no_run_of_three_and_is_idempotent():
    long_run = "`" * 50
    once = _fence_safe(long_run)
    assert "```" not in once
    assert _fence_safe(once) == once
    assert _fence_safe(BASE_CODE) == BASE_CODE
