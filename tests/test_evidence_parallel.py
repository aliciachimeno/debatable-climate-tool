import requests

from climate_claims.analysis import plan
from climate_claims.evidence import pipeline
from climate_claims.schemas import Analysis, KeyTerm, Window


class FakeStore:
    def doc_hashes(self):
        return {"d.pdf": "abc" * 10}


class FakeRetriever:
    store = FakeStore()

    def search(self, q):
        return [Window("d.pdf", 0, 1, 0.9, ["Alpha."], [(1, "Alpha."), (1, "Beta.")])]


def make_analysis():
    return Analysis(claim="c", key_terms=[KeyTerm("c", "cc")], expanded_claim="e",
                    questions=["q"], arguments=["a1", "h1", "a3"])


def test_order_preserved_and_errors_isolated(monkeypatch):
    def fake_chat(system, user, temperature=0.2, retries=2):
        if "h1" in user:
            raise requests.Timeout("slow")
        return {"findings": [{"statement": "s", "quote": "Alpha.", "passage_id": "d.pdf:0-1"}]}

    def no_plan(*args, **kwargs):                      # planning must not need a real model in tests
        raise ValueError("no plan in this test")

    monkeypatch.setattr(pipeline, "chat_json", fake_chat)
    monkeypatch.setattr(plan, "chat_json", no_plan)
    monkeypatch.setattr(pipeline, "load_prompt", lambda name: "sys")

    out = pipeline.run_evidence(make_analysis(), FakeRetriever())
    assert [e["argument_id"] for e in out["evidence"]] == ["A01", "A02", "A03"]
    assert [e["argument"] for e in out["evidence"]] == ["a1", "h1", "a3"]
    assert out["plan_error"].startswith("Could not plan the evidence search")
    assert "error" in out["evidence"][1]               # h1 timed out, run continued
    assert out["evidence"][0]["findings"][0]["pages"] == [1]
    assert out["evidence"][2]["findings"]               # a3 ok