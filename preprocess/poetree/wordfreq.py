#!/usr/bin/env python3

import json
import re
from collections import Counter, defaultdict
import nltk
from nltk.corpus import stopwords
from poetree import POET, POET_NAME

INPUT = f"../output/Whitman_Walt_all_poems_tokens.json"
OUTPUT = f"./{POET}/poetry_analysis.json"

TOP_WORDS = 200
TOP_PHRASES = 15
PHRASE_LENGTHS = (2, 3, 4)

nltk.download("stopwords", quiet=True)
STOP_WORDS = set(stopwords.words("english"))

word_counts = Counter()
word_poems = defaultdict(set)
word_forms = defaultdict(Counter)
word_pos = defaultdict(Counter)
word_occurrences = defaultdict(list)

phrase_counts = Counter()
phrase_poems = defaultdict(set)
phrase_occurrences = defaultdict(list)

entity_counts = Counter()
entity_occurrences = defaultdict(list)

srl_counts = Counter()
srl_occurrences = defaultdict(list)

dep_counts = Counter()
sdp_counts = Counter()


def is_word(token):
    return bool(re.search(r"[a-zA-Z]", token))


def normalize(token):
    return str(token).lower()


def get_sentence(tokens):
    return " ".join(tokens)


with open(INPUT, "r") as f:
    poems = json.load(f)


for poem_index, poem in enumerate(poems):
    title = poem.get("title", "Unknown")
    author = poem.get("author", "Unknown")
    content = poem.get("content", {})

    tok = content.get("tok", [])
    lem = content.get("lem", [])
    pos = content.get("pos", [])
    ner = content.get("ner", [])
    srl = content.get("srl", [])
    dep = content.get("dep", [])
    sdp = content.get("sdp", [])

    poem_id = f"{author}::{title}"

    for si, tokens in enumerate(tok):

        lemmas = lem[si] if si < len(lem) else tokens
        tags = pos[si] if si < len(pos) else []

        sentence = get_sentence(tokens)

        # Token-level frequency and concordance
        for i, token in enumerate(tokens):

            lemma = normalize(lemmas[i])
            tag = tags[i] if i < len(tags) else None

            if not is_word(lemma) or lemma in STOP_WORDS or lemma == "#crd#":
                continue

            word_counts[lemma] += 1
            word_poems[lemma].add(poem_id)
            word_forms[lemma][token] += 1

            if tag:
                word_pos[lemma][tag] += 1

            word_occurrences[lemma].append(
                {
                    # "title": title,
                    # "author": author,
                    "poem_index": poem_index,
                    "sentence_index": si,
                    "token_index": i,
                    # "word": token,
                    # "sentence": sentence,
                }
            )

        # N-gram frequency and concordance
        for n in PHRASE_LENGTHS:
            for i in range(len(lemmas) - n + 1):

                phrase_tokens = [normalize(w) for w in lemmas[i : i + n]]

                if not all(is_word(w) and w not in STOP_WORDS for w in phrase_tokens):
                    continue

                phrase = " ".join(phrase_tokens)
                original = " ".join(tokens[i : i + n])

                phrase_counts[phrase] += 1
                phrase_poems[phrase].add(poem_id)

                phrase_occurrences[phrase].append(
                    {
                        # "title": title,
                        # "author": author,
                        "poem_index": poem_index,
                        "sentence_index": si,
                        # "sentence": sentence,
                        "original_phrase": original,
                        "token_start": i,
                        "token_end": i + n,
                    }
                )

# Build results
top_words = word_counts.most_common(TOP_WORDS)
top_phrases = phrase_counts.most_common(TOP_PHRASES)

results = {
    "words": [
        {
            "lemma": word,
            "count": count,
            "poem_count": len(word_poems[word]),
            "forms": word_forms[word].most_common(),
            "pos": word_pos[word].most_common(),
            "occurrences": word_occurrences[word],
        }
        for word, count in top_words
    ],
    "phrases": [
        {
            "phrase": phrase,
            "count": count,
            "poem_count": len(phrase_poems[phrase]),
            "occurrences": phrase_occurrences[phrase],
        }
        for phrase, count in top_phrases
    ]
}


with open(OUTPUT, "w") as f:
    json.dump(results, f, indent=2, ensure_ascii=False)

print(f"Saved results to {OUTPUT}")
