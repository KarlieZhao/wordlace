#!/usr/bin/env python3

import argparse
import json
import os
import shutil
import sys
import time
from pathlib import Path
import requests

HERE = os.path.dirname(os.path.realpath(__file__))
DEFAULT_FILENAME = "all_poems"
POET = "Whitman_Walt"
POET_NAME = "Walt Whitman"


SERVER = os.getenv("HANLP_SERVER", "http://localhost:1234")

parser = argparse.ArgumentParser()
parser.add_argument("filename", nargs="?", default=DEFAULT_FILENAME)
parser.add_argument(
    "--skip-tasks",
    default="",
    help="comma-separated tasks to skip, e.g. srl,sdp,con",
)
args = parser.parse_args()

filename = args.filename
INPUT = Path(f"./poetree/{POET}/{filename}.json")

start_time = time.perf_counter()


def check_server():
    try:
        r = requests.get(f"{SERVER}/health", timeout=5)
        r.raise_for_status()
        info = r.json()
        print(
            f"Server OK ({info.get('model')} model, "
            f"{info.get('cached_paragraphs')} paragraphs cached)."
        )
    except requests.RequestException as e:
        sys.exit(
            f"Can't reach HanLP server at {SERVER}: {e}\n"
            f"Start it with: python app.py"
        )


def run():
    check_server()

    with open(INPUT, "r", encoding="utf-8") as file:
        data = json.load(file)

    poems = []

    for collection in data:
        poems.append(
            {
                "author": POET_NAME,
                "title": collection["title"],
                "type": collection.get("type", "word"),
                "paragraphs": collection.get("paragraphs", []),
            }
        )

    print(f"\nLoaded {len(poems)} collections.")
    print("Processing dependency...")

    process_start = time.perf_counter()

    params = {"skip_tasks": args.skip_tasks} if args.skip_tasks else None

    try:
        resp = requests.post(f"{SERVER}/parse", json=poems, params=params, timeout=None)
        resp.raise_for_status()

    except requests.RequestException as e:
        detail = getattr(e.response, "text", "") if hasattr(e, "response") else ""
        sys.exit(f"Request failed: {e}\n{detail}")

    outgoing = resp.json()

    process_time = time.perf_counter() - process_start

    print(f"Dependency processing completed in {process_time:.2f} seconds.")

    # Save output as a JSON array.
    os.makedirs("output", exist_ok=True)

    tok_path = Path("output") / f"{POET}_{filename}_tokens.json"

    with open(tok_path, "w", encoding="utf-8") as f:
        json.dump(outgoing, f, ensure_ascii=False, indent=2)

    print(f"Created dependency output: {tok_path}")

    # Copy to web public directory.
    destination = Path(HERE).parent / "web2" / "public"
    destination.mkdir(parents=True, exist_ok=True)

    shutil.copy2(tok_path, destination / tok_path.name)

    print(f"Data copied to {destination}.")


if __name__ == "__main__":
    run()

    total_time = time.perf_counter() - start_time

    print()
    print("Done.")
    print(f"Total runtime: {total_time:.2f}s ({total_time / 60:.2f} min)")
