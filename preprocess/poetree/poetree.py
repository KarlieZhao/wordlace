#!/usr/bin/env python3

# download
POET = "Whitman_Walt"
POET_NAME = "Walt Whitman"
# from huggingface_hub import snapshot_download

# snapshot_download(
#     repo_id="AlekseyCalvin/PoeTree_en",
#     repo_type="dataset",
#     allow_patterns=f"{POET}/**",
#     local_dir="./PoeTree_en"
# )


# process them into one file
import json
from pathlib import Path

INPUT_DIR = Path(f"./PoeTree_en/{POET}")
OUTPUT_FILE = Path(f"./{POET}/all_poems.json")

poems = []

for file_path in sorted(INPUT_DIR.glob("*.json")):
    with file_path.open("r", encoding="utf-8") as f:
        data = json.load(f)

    poem = {
        "author": POET_NAME,
        "title": data.get("title", file_path.stem),
        "paragraphs": [
            line.get("text", "") for line in data.get("body", []) if line.get("text")
        ],
    }

    poems.append(poem)

with OUTPUT_FILE.open("w", encoding="utf-8") as f:
    json.dump(poems, f, ensure_ascii=False, indent=2)

print(f"Processed {len(poems)} poems.")
print(f"Saved to {OUTPUT_FILE}")
