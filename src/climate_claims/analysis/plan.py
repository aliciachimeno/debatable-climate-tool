"""Stage 4 planning: between the implied arguments and the evidence search.

Each implied argument becomes one evidence need: the argument itself (never reworded), what a
supporting and a contradicting source would look like, and search queries written in the
documents' vocabulary. An argument the model leaves out of its plan is still searched, with
the argument itself as the query.
"""
import json

from ..llm import chat_json, load_prompt
from ..schemas import Analysis, EvidenceNeed, argument_id

MAX_QUERIES = 4


def basic_need(analysis: Analysis, n: int) -> EvidenceNeed:
    """Fallback for argument n (1-based): search with the argument and the expanded claim."""
    text = analysis.arguments[n - 1]
    queries = list(dict.fromkeys(q for q in (text, analysis.expanded_claim) if q))
    return EvidenceNeed(argument_id(n), text, "", "", queries)


def basic_needs(analysis: Analysis) -> list[EvidenceNeed]:
    return [basic_need(analysis, n) for n in range(1, len(analysis.arguments) + 1)]


def parse_needs(data: dict, analysis: Analysis) -> list[EvidenceNeed]:
    """One need per argument, in argument order. Malformed or missing plan items fall back
    to the basic need for that argument; a plan with no usable item at all is an error."""
    raw = data.get("arguments") if isinstance(data, dict) else None
    if not isinstance(raw, list):
        raise ValueError("The plan has no 'arguments' list")
    planned: dict[int, dict] = {}
    for item in raw:
        if not isinstance(item, dict):
            continue
        try:
            n = int(item["n"])
            queries = list(dict.fromkeys(q.strip() for q in item["queries"]
                                         if isinstance(q, str) and q.strip()))
        except (KeyError, TypeError, ValueError):
            continue
        if 1 <= n <= len(analysis.arguments) and queries and n not in planned:
            planned[n] = {**item, "queries": queries[:MAX_QUERIES]}
    if not planned:
        raise ValueError("The plan contains no valid entry for any argument")
    needs = []
    for n in range(1, len(analysis.arguments) + 1):
        p = planned.get(n)
        if p is None:
            needs.append(basic_need(analysis, n))
            continue
        needs.append(EvidenceNeed(argument_id(n), analysis.arguments[n - 1],
                                  str(p.get("supporting", "")).strip(),
                                  str(p.get("refuting", "")).strip(), p["queries"]))
    return needs


def plan_payload(analysis: Analysis, documents: list[str]) -> dict:
    return {
        "analysis": {
            "claim": analysis.claim,
            "expanded_claim": analysis.expanded_claim,
            "questions": analysis.questions,
            "arguments": [{"n": i, "argument": a} for i, a in enumerate(analysis.arguments, 1)],
        },
        "available_documents": documents,
    }


def make_plan(analysis: Analysis, documents: list[str]) -> list[EvidenceNeed]:
    data = chat_json(load_prompt("plan"),
                     json.dumps(plan_payload(analysis, documents), ensure_ascii=False, indent=1),
                     temperature=0.2)
    return parse_needs(data, analysis)
