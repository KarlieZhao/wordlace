#!/usr/bin/env python3
"""
HanLP parsing API.

The model is loaded ONCE at startup and reused for every request.

Run (dev):
    python app.py

Run (prod, one process so the model is only in memory once):
    gunicorn -w 1 --threads 4 -b 0.0.0.0:5000 --timeout 600 app:app

Endpoints:
    GET  /health
    POST /parse                 body: one poem object or a list of poem objects
    POST /process/<name>        server-side file mode, mirrors the old script
"""

import json
import os
import re
import shutil
import threading
import time
from collections import OrderedDict
from pathlib import Path

import hanlp
from flask import Flask, jsonify, request
from flask_cors import CORS

HERE = Path(__file__).resolve().parent

MODELS = {
    "large": hanlp.pretrained.mtl.EN_TOK_LEM_POS_NER_SRL_UDEP_SDP_CON_MODERNBERT_LARGE,
    "base": hanlp.pretrained.mtl.EN_TOK_LEM_POS_NER_SRL_UDEP_SDP_CON_MODERNBERT_BASE,
}
MODEL_SIZE = os.getenv("HANLP_MODEL", "large").lower()
DEVICE = os.getenv("HANLP_DEVICE")  # e.g. "0" for first GPU; unset = auto
BATCH_SIZE = int(os.getenv("HANLP_BATCH", "64"))  # paragraphs per model call
CACHE_MAX = int(os.getenv("HANLP_CACHE_MAX", "50000"))  # cached paragraphs

INPUT_DIR = HERE / "poetree"
OUTPUT_DIR = HERE / "output"
PUBLIC_DIR = HERE.parent / "web2" / "public"

# Model
print(f"Loading HanLP model ({MODEL_SIZE})...")
_t = time.perf_counter()
kwargs = {"devices": int(DEVICE)} if DEVICE is not None else {}
HanLP = hanlp.load(MODELS[MODEL_SIZE], **kwargs)
print(f"Model loaded in {time.perf_counter() - _t:.2f}s")


HanLP(["Warm up."])
print("Warm-up done.")


_model_lock = threading.Lock()
_cache = OrderedDict()
_cache_lock = threading.Lock()


def _cache_get(key):
    with _cache_lock:
        if key in _cache:
            _cache.move_to_end(key)
            return _cache[key]
    return None


def _cache_put(key, value):
    with _cache_lock:
        _cache[key] = value
        _cache.move_to_end(key)
        while len(_cache) > CACHE_MAX:
            _cache.popitem(last=False)


# parsing
def parse_paragraphs(paragraphs, skip_tasks=()):
    """Return one {task_key: value} dict per input paragraph.

    - Duplicate / previously seen paragraphs are served from cache.
    - Everything else goes through the model in large batches.
    """
    skip = tuple(sorted(skip_tasks))
    results = [None] * len(paragraphs)

    # dedupe within the request
    todo = OrderedDict()  # paragraph -> [indices]
    for i, p in enumerate(paragraphs):
        hit = _cache_get((p, skip))
        if hit is not None:
            results[i] = hit
        else:
            todo.setdefault(p, []).append(i)

    unique = list(todo.keys())
    for start in range(0, len(unique), BATCH_SIZE):
        chunk = unique[start:start + BATCH_SIZE]
        with _model_lock:
            doc = HanLP(chunk, skip_tasks=list(skip)) if skip else HanLP(chunk)

        for j, para in enumerate(chunk):
            per_para = {
                k: v[j]
                for k, v in doc.items()
                if isinstance(v, list) and len(v) == len(chunk)
            }
            _cache_put((para, skip), per_para)
            for idx in todo[para]:
                results[idx] = per_para

    return results


def process_poems(poems, skip_tasks=()):
    """
    flattened all paragraphs from all poems into a single batched run,
    then split back into per-poem documents.
    """
    flat, spans = [], []
    for poem in poems:
        paras = poem.get("paragraphs") or []
        spans.append((len(flat), len(flat) + len(paras)))
        flat.extend(paras)

    parsed = parse_paragraphs(flat, skip_tasks) if flat else []

    out = []
    for poem, (a, b) in zip(poems, spans):
        if a == b:  # no paragraphs -> skipped, like the script did
            continue
        chunk = parsed[a:b]
        keys = chunk[0].keys()
        out.append({
            "title": poem.get("title", "Unknown"),
            "author": poem.get("author", "Unknown"),
            "content": {k: [p[k] for p in chunk] for k in keys},
        })
    return out


# Flask
app = Flask(__name__)
CORS(
    app,
    origins=os.getenv("CORS_ORIGINS", "http://localhost:5174").split(","),
    expose_headers=["X-Processing-Seconds"],
)
app.json.ensure_ascii = False
app.json.sort_keys = False
app.json.ensure_ascii = False
app.json.sort_keys = False


def _get_skip_tasks(body):
    """skip_tasks from ?skip_tasks=srl,sdp,con or from a JSON body field."""
    raw = request.args.get("skip_tasks")
    if raw:
        return [s.strip() for s in raw.split(",") if s.strip()]
    if isinstance(body, dict):
        v = body.get("skip_tasks")
        if isinstance(v, str):
            return [v]
        if isinstance(v, list):
            return v
    return []


@app.get("/health")
def health():
    return jsonify(status="ok", model=MODEL_SIZE, cached_paragraphs=len(_cache))


@app.post("/parse")
def parse():
    """
    Body: {"title": "...", "author": "...", "paragraphs": ["...", ...]}
          or a list of those objects, or {"poems": [...], "skip_tasks": [...]}.
    Query: ?skip_tasks=srl,sdp,con to skip slow tasks.
    Returns the same structure as the old script's output file.
    """
    body = request.get_json(silent=True)
    if body is None:
        return jsonify(error="Expected a JSON body"), 400

    skip = _get_skip_tasks(body)

    if isinstance(body, list):
        poems, single = body, False
    elif isinstance(body, dict) and "poems" in body:
        poems, single = body["poems"], False
    elif isinstance(body, dict):
        poems, single = [body], True
    else:
        return jsonify(error="Body must be an object or a list of objects"), 400

    if not all(isinstance(p, dict) for p in poems):
        return jsonify(error="Each poem must be an object"), 400

    start = time.perf_counter()
    result = process_poems(poems, skip)
    elapsed = time.perf_counter() - start

    resp = jsonify(result[0] if (single and result) else result)
    resp.headers["X-Processing-Seconds"] = f"{elapsed:.3f}"
    return resp


_SAFE_NAME = re.compile(r"^[A-Za-z0-9_\-]+$")


@app.post("/process/<name>")
def process_file(name):
    """
    Server-side equivalent of the original script:
    reads poetree/<name>.json, writes output/<name>_tokens.json,
    and copies it to ../web2/public.
    """
    if not _SAFE_NAME.match(name):
        return jsonify(error="Invalid name"), 400

    src = INPUT_DIR / f"{name}.json"
    if not src.is_file():
        return jsonify(error=f"{src.name} not found"), 404

    body = request.get_json(silent=True)
    skip = _get_skip_tasks(body)

    start = time.perf_counter()
    with open(src, "r", encoding="utf-8") as f:
        poems = json.load(f)
    result = process_poems(poems, skip)

    OUTPUT_DIR.mkdir(exist_ok=True)
    out_path = OUTPUT_DIR / f"{name}_tokens.json"
    with open(out_path, "w", encoding="utf-8") as f:
        json.dump(result, f, ensure_ascii=False, indent=2)

    copied_to = None
    if PUBLIC_DIR.is_dir():
        shutil.copy(out_path, PUBLIC_DIR)
        copied_to = str(PUBLIC_DIR)

    return jsonify(
        poems=len(result),
        output=str(out_path),
        copied_to=copied_to,
        seconds=round(time.perf_counter() - start, 3),
    )


if __name__ == "__main__":
    # threaded=True is fine: inference is serialized by _model_lock.
    app.run(host="0.0.0.0", port=1234, threaded=True)