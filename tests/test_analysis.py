"""Stages 1-3 (analysis) and the stage 4 plan, on the reference case."""
import json
from pathlib import Path

import pytest

from climate_claims.analysis import plan
from climate_claims.llm import load_prompt
from climate_claims.schemas import MAX_ARGUMENTS, Analysis

REFERENCE = json.loads((Path(__file__).parent / "fixtures" / "climate_has_always_changed.json").read_text())


def reference() -> Analysis:
    return Analysis.from_dict(REFERENCE)


def test_reference_case_round_trips():
    a = reference()
    assert [t.expression for t in a.key_terms] == ["Always", "Climate", "Changed"]
    assert a.expanded_claim.startswith("Earth's climate has experienced variations")
    assert len(a.questions) == 4 and len(a.arguments) == 2
    assert Analysis.from_dict(a.to_dict()) == a


def test_reference_case_is_the_prompt_example():
    prompt = load_prompt("analyze")
    for text in (REFERENCE["expanded_claim"], *REFERENCE["questions"], *REFERENCE["arguments"]):
        assert text in prompt


@pytest.mark.parametrize("field,value,match", [
    ("key_terms", [], "climate analysis"),
    ("expanded_claim", " ", "climate analysis"),
    ("questions", [""], "questions"),
    ("arguments", [], "arguments"),
    ("key_terms", [{"expression": "x"}], "missing or invalid"),
])
def test_invalid_analysis_is_rejected(field, value, match):
    with pytest.raises(ValueError, match=match):
        Analysis.from_dict({**REFERENCE, field: value})


def test_arguments_are_capped():
    a = Analysis.from_dict({**REFERENCE, "arguments": [f"a{i}" for i in range(10)]})
    assert len(a.arguments) == MAX_ARGUMENTS


def test_plan_gives_one_need_per_argument_in_order():
    a = reference()
    needs = plan.parse_needs({"arguments": [
        {"n": 2, "supporting": "s2", "refuting": "r2", "queries": ["q", "q", " q2 ", 3, "q3", "q4", "q5"]},
        {"n": "1", "supporting": "s1", "refuting": "r1", "queries": ["p"]},
        {"n": 9, "queries": ["out of range"]},
        "junk",
    ]}, a)
    assert [n.id for n in needs] == ["A01", "A02"]
    assert [n.proposition for n in needs] == a.arguments          # the arguments are never reworded
    assert needs[1].queries == ["q", "q2", "q3", "q4"]
    assert (needs[0].supporting, needs[0].refuting) == ("s1", "r1")


def test_argument_left_out_of_the_plan_is_still_searched():
    a = reference()
    needs = plan.parse_needs({"arguments": [{"n": 1, "queries": ["p"]}]}, a)
    assert needs[1].id == "A02" and needs[1].queries == [a.arguments[1], a.expanded_claim]


def test_unusable_plan_is_an_error():
    with pytest.raises(ValueError, match="no 'arguments'"):
        plan.parse_needs({}, reference())
    with pytest.raises(ValueError, match="no valid entry"):
        plan.parse_needs({"arguments": [{"n": 1, "queries": []}]}, reference())


def test_plan_payload_numbers_the_arguments():
    p = plan.plan_payload(reference(), ["d.pdf"])
    assert p["analysis"]["arguments"][1] == {"n": 2, "argument": REFERENCE["arguments"][1]}
    assert p["available_documents"] == ["d.pdf"]
