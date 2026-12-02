#!/usr/bin/env python3
"""
  1 download  poems from HuggingFace (PoeTree_en)
  2 collapse  per-poem files -> one all_poems.json
  3 parse     all_poems.json -> HanLP (light: tok/lem/pos/ner only)
  4 analyze   top words + top phrases (with sentence locations)
  5 compile   top words/phrases -> collections in deps.py input format
  6 deps      collections -> HanLP (full: dependencies, srl, sdp, ...)

Usage:
  python poet.py Whitman_Walt
  python poet.py Dickinson_Emily --name "Emily Dickinson"
  python poet.py Whitman_Walt --start analyze        # resume from a stage
  python poet.py Whitman_Walt --start parse --stop analyze
"""

import argparse
import json
import os
import re
import shutil
import sys
import time
from collections import Counter, defaultdict
from pathlib import Path

import requests

# ----------------------------------------------------------------- config
SERVER = os.getenv("HANLP_SERVER", "http://localhost:1234")
DATA_DIR = Path("./data")
HF_REPO = "AlekseyCalvin/PoeTree_en"
HF_LOCAL = Path("./PoeTree_en")
WEB_PUBLIC = Path(__file__).resolve().parent / "web2" / "public"

TOP_WORDS = 200
TOP_PHRASES = 15
PHRASE_LENGTHS = (2, 3, 4)

# Pass 1 only needs tokens/lemmas/POS; skip the expensive parsers.
PASS1_SKIP = "dep,srl,sdp,con"
# Pass 2 wants everything (set e.g. "con" here if you want to skip tasks).
PASS2_SKIP = ""

STAGES = ["download", "collapse", "parse", "analyze", "compile", "deps"]


# ------------------------------------------------------------------ paths
class Ctx:
    def __init__(self, poet, name):
        self.poet = poet
        # "Whitman_Walt" -> "Walt Whitman"
        self.name = name or " ".join(reversed(poet.split("_")))
        d = DATA_DIR / poet
        d.mkdir(parents=True, exist_ok=True)
        self.raw = d / "all_poems.json"
        self.pass1 = d / "pass1_tokens.json"
        self.analysis = d / "analysis.json"
        self.topwords = d / "topwords_collections.json"
        self.final = d / f"{poet}_topwords_deps.json"


def load(p):
    with open(p, encoding="utf-8") as f:
        return json.load(f)


def save(obj, p):
    Path(p).parent.mkdir(parents=True, exist_ok=True)
    with open(p, "w", encoding="utf-8") as f:
        json.dump(obj, f, ensure_ascii=False, indent=2)


# ----------------------------------------------------------------- HanLP
def hanlp_parse(items, skip_tasks=""):
    try:
        r = requests.get(f"{SERVER}/health", timeout=5)
        r.raise_for_status()
        info = r.json()
        print(
            f"  HanLP OK ({info.get('model')}, "
            f"{info.get('cached_paragraphs')} paragraphs cached)"
        )
    except requests.RequestException as e:
        sys.exit(
            f"Can't reach HanLP server at {SERVER}: {e}\n"
            f"Start it with: python app.py"
        )

    params = {"skip_tasks": skip_tasks} if skip_tasks else None
    t = time.perf_counter()
    try:
        resp = requests.post(f"{SERVER}/parse", json=items, params=params, timeout=None)
        resp.raise_for_status()
    except requests.RequestException as e:
        detail = getattr(getattr(e, "response", None), "text", "")
        sys.exit(f"Parse request failed: {e}\n{detail}")
    print(f"  parsed {len(items)} items in {time.perf_counter() - t:.1f}s")
    return resp.json()


# ----------------------------------------------------------------- stages
def stage_download(c):
    from huggingface_hub import snapshot_download

    snapshot_download(
        repo_id=HF_REPO,
        repo_type="dataset",
        allow_patterns=f"{c.poet}/**",
        local_dir=str(HF_LOCAL),
    )


def stage_collapse(c):
    src = HF_LOCAL / c.poet
    if not src.exists():
        sys.exit(f"{src} not found - run the download stage first.")
    poems = []
    for fp in sorted(src.glob("*.json")):
        data = load(fp)
        poems.append(
            {
                "author": c.name,
                "title": data.get("title", fp.stem),
                "type": "poem",
                "paragraphs": [
                    l["text"] for l in data.get("body", []) if l.get("text")
                ],
            }
        )
    save(poems, c.raw)
    print(f"  {len(poems)} poems -> {c.raw}")


def stage_parse(c):
    poems = load(c.raw)
    out = hanlp_parse(poems, PASS1_SKIP)
    save(out, c.pass1)
    print(f"  -> {c.pass1}")


def stage_analyze(c):
    import nltk
    from nltk.corpus import stopwords

    nltk.download("stopwords", quiet=True)
    stop = set(stopwords.words("english"))

    is_word = lambda t: bool(re.search(r"[a-zA-Z]", t))

    w_count, w_poems, w_loc = Counter(), defaultdict(set), defaultdict(set)
    p_count, p_poems, p_loc = Counter(), defaultdict(set), defaultdict(set)

    for pi, poem in enumerate(load(c.pass1)):
        content = poem.get("content", {})
        tok, lem = content.get("tok", []), content.get("lem", [])

        for si, tokens in enumerate(tok):
            lemmas = [str(x).lower() for x in (lem[si] if si < len(lem) else tokens)]

            for l in lemmas:
                if is_word(l) and l not in stop and l != "#crd#":
                    w_count[l] += 1
                    w_poems[l].add(pi)
                    w_loc[l].add((pi, si))

            for n in PHRASE_LENGTHS:
                for i in range(len(lemmas) - n + 1):
                    gram = lemmas[i : i + n]
                    if all(is_word(w) and w not in stop for w in gram):
                        ph = " ".join(gram)
                        p_count[ph] += 1
                        p_poems[ph].add(pi)
                        p_loc[ph].add((pi, si))

    def pack(counter, poems, locs, n, key):
        return [
            {
                key: k,
                "count": v,
                "poem_count": len(poems[k]),
                "locations": sorted(locs[k]),
            }
            for k, v in counter.most_common(n)
        ]

    save(
        {
            "words": pack(w_count, w_poems, w_loc, TOP_WORDS, "lemma"),
            "phrases": pack(p_count, p_poems, p_loc, TOP_PHRASES, "phrase"),
        },
        c.analysis,
    )
    print(f"  top {TOP_WORDS} words, top {TOP_PHRASES} phrases -> {c.analysis}")


def stage_compile(c):
    poems = load(c.raw)
    analysis = load(c.analysis)

    def sentences(locs):
        out = []
        for pi, si in locs:  # locs are already unique
            paras = poems[pi].get("paragraphs", [])
            if pi < len(poems) and si < len(paras) and paras[si].strip():
                out.append(paras[si].strip())
        return out

    collections = []
    for kind, key, field in (
        ("word", "words", "lemma"),
        ("phrase", "phrases", "phrase"),
    ):
        for item in analysis[key]:
            paras = sentences(item["locations"])
            if paras:
                collections.append(
                    {
                        "author": c.name,
                        "title": item[field],
                        "type": kind,
                        "count": item["count"],
                        "poem_count": item["poem_count"],
                        "paragraphs": paras,
                    }
                )

    save(collections, c.topwords)
    print(f"  {len(collections)} collections -> {c.topwords}")


def stage_deps(c):
    out = hanlp_parse(load(c.topwords), PASS2_SKIP)
    save(out, c.final)
    print(f"  -> {c.final}")
    if WEB_PUBLIC.parent.exists():
        WEB_PUBLIC.mkdir(parents=True, exist_ok=True)
        shutil.copy2(c.final, WEB_PUBLIC / c.final.name)
        print(f"  copied to {WEB_PUBLIC}")


# ------------------------------------------------------------------- main
def main():
    ap = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawTextHelpFormatter
    )
    ap.add_argument("poet", help='PoeTree folder name, e.g. "Whitman_Walt"')
    ap.add_argument("--name", help='display name, e.g. "Walt Whitman"')
    ap.add_argument("--start", choices=STAGES, default=STAGES[0])
    ap.add_argument("--stop", choices=STAGES, default=STAGES[-1])
    args = ap.parse_args()

    c = Ctx(args.poet, args.name)
    funcs = dict(
        zip(
            STAGES,
            [
                stage_download,
                stage_collapse,
                stage_parse,
                stage_analyze,
                stage_compile,
                stage_deps,
            ],
        )
    )
    run = STAGES[STAGES.index(args.start) : STAGES.index(args.stop) + 1]

    t0 = time.perf_counter()
    print(f"Poet: {c.name} ({c.poet})")
    for i, s in enumerate(run, 1):
        print(f"\n[{i}/{len(run)}] {s}")
        funcs[s](c)
    print(f"\nDone in {time.perf_counter() - t0:.1f}s")


if __name__ == "__main__":
    main()
