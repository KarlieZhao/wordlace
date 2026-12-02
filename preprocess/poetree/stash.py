#!/usr/bin/env python3

import json
import re
from pathlib import Path

RAW_INPUT = Path("./emily_dickinson.json")
ANALYSIS_INPUT = Path("./emily_dickinson/poetry_analysis.json")
OUTPUT = Path("./emily_dickinson/topwords.json")


def collect_sentences(occurrences, poems):
    sentences = []
    seen = set()

    for occurrence in occurrences:
        poem_index = occurrence["poem_index"]
        sentence_index = occurrence["sentence_index"]

        if poem_index >= len(poems):
            continue

        poem = poems[poem_index]
        paragraphs = poem.get("paragraphs", [])

        if sentence_index >= len(paragraphs):
            continue

        sentence = paragraphs[sentence_index].strip()

        if not sentence:
            continue

        key = (poem_index, sentence_index)

        if key in seen:
            continue

        seen.add(key)
        sentences.append(sentence)

    return sentences


def build_collection(item, poems, item_type):
    title = item["lemma"] if item_type == "word" else item["phrase"]

    sentences = collect_sentences(item["occurrences"], poems)

    return {
        "type": item_type,
        "title": title,
        "count": item["count"],
        "poem_count": item["poem_count"],
        "paragraphs": sentences,
    }


def main():
    with open(RAW_INPUT, "r", encoding="utf-8") as f:
        poems = json.load(f)

    with open(ANALYSIS_INPUT, "r", encoding="utf-8") as f:
        analysis = json.load(f)

    author = poems[0].get("author", "Unknown") if poems else "Unknown"

    collections = []

    for word in analysis.get("words", []):
        collections.append(build_collection(word, poems, "word"))

    for phrase in analysis.get("phrases", []):
        collections.append(build_collection(phrase, poems, "phrase"))

    result = {"author": author, "collections": collections}

    OUTPUT.parent.mkdir(parents=True, exist_ok=True)

    with open(OUTPUT, "w", encoding="utf-8") as f:
        json.dump(result, f, indent=2, ensure_ascii=False)

    print(f"Saved {len(collections)} collections to {OUTPUT}")

    for collection in collections:
        print(
            f'{collection["type"]}: {collection["title"]} '
            f'({len(collection["paragraphs"])} sentences)'
        )


if __name__ == "__main__":
    main()
