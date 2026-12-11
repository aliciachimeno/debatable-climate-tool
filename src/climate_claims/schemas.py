from dataclasses import asdict, dataclass, field

MAX_ARGUMENTS = 6


def argument_id(n: int) -> str:
    """'A01', 'A02' ... the id of the n-th implied argument (1-based)."""
    return f"A{n:02d}"


@dataclass
class KeyTerm:
    expression: str              # the words as they appear in the claim
    interpretation: str          # what they mean, expanded in context


@dataclass
class Analysis:
    """Stages 1 to 3: what the claim says, what it makes us ask, what people derive from it."""
    claim: str
    key_terms: list[KeyTerm]     # 1. climate analysis: each key expression and its expanded reading
    expanded_claim: str          # 1. the claim rewritten with the expanded readings
    questions: list[str]         # 2. scientific and analytical questions the claim raises
    arguments: list[str]         # 3. implied, debatable arguments (Argument 01, 02 ...)

    @classmethod
    def from_dict(cls, d: dict) -> "Analysis":
        """Build from LLM output (plus a 'claim' key) or from a saved analysis.json."""
        try:
            a = cls(
                claim=str(d["claim"]),
                key_terms=[KeyTerm(str(x["expression"]).strip(), str(x["interpretation"]).strip())
                           for x in d["key_terms"]],
                expanded_claim=str(d["expanded_claim"]).strip(),
                questions=[str(q).strip() for q in d["questions"] if str(q).strip()],
                arguments=[str(x).strip() for x in d["arguments"] if str(x).strip()][:MAX_ARGUMENTS],
            )
        except (KeyError, TypeError) as e:
            raise ValueError(f"LLM output missing or invalid field: {e!r}") from e
        if not a.key_terms or not a.expanded_claim:
            raise ValueError("The climate analysis (key terms and expanded claim) is empty")
        if not a.questions:
            raise ValueError("No questions were derived from the claim")
        if not a.arguments:
            raise ValueError("No implied arguments were derived from the claim")
        return a

    def to_dict(self) -> dict:
        return asdict(self)


@dataclass
class Window:
    """A sentence hit expanded with its surrounding context."""
    doc: str
    lo: int                      # first sentence idx in the window
    hi: int                      # last sentence idx in the window
    score: float
    hit_sentences: list[str]
    sentences: list[tuple[int, str]] = field(default_factory=list)   # (page, text)

    @property
    def id(self) -> str:
        return f"{self.doc}:{self.lo}-{self.hi}"

    @property
    def text(self) -> str:
        return " ".join(t for _, t in self.sentences)


@dataclass
class Finding:
    statement: str
    quote: str
    document: str
    pages: list[int]
    passage_id: str
    label: str = ""
    url: str = ""
    likelihood: str | None = None       # IPCC calibrated term found in the quote
    confidence: str | None = None
    stated_as_fact: bool = False
    also_in: list[dict] = field(default_factory=list)   # same quote found in other documents
    stance: str | None = None           # supports | refutes | context, relative to the proposition


# ---- stage 4 plan: how to search the evidence for and against each implied argument ----
STANCES = ("supports", "refutes", "context")


@dataclass
class EvidenceNeed:
    """One implied argument, and what evidence for and against it looks like."""
    id: str                      # argument id: A01, A02 ...
    proposition: str             # the argument, exactly as stage 3 worded it
    supporting: str              # what a source supporting the argument would say
    refuting: str                # what a source contradicting it would say
    queries: list[str]           # declarative retrieval queries, in the documents' vocabulary
