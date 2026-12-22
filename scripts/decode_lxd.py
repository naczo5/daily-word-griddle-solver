#!/usr/bin/env python3
"""Decode a LeXpert binary lexicon (.lxd) file into a plain-text word list."""

import argparse
import struct
from pathlib import Path


def decode_lxd(lxd_path: str | Path) -> tuple[dict, list[str]]:
    data = Path(lxd_path).read_bytes()
    if len(data) < 64:
        raise ValueError(f"File too small to be a valid .lxd lexicon: {len(data)} bytes")

    hdr_size, num_nodes = struct.unpack_from("<II", data, 0)
    if hdr_size < 64 or hdr_size + num_nodes * 4 != len(data):
        raise ValueError(
            f"Unexpected .lxd layout: hdr_size={hdr_size}, num_nodes={num_nodes}, file_size={len(data)}"
        )

    name = data[8:40].split(b"\x00", 1)[0].decode("ascii", errors="replace").strip()
    date = data[40:60].split(b"\x00", 1)[0].decode("ascii", errors="replace").strip()
    expected_words = struct.unpack_from("<I", data, 60)[0]

    nodes = struct.unpack_from(f"<{num_nodes}I", data, hdr_size)
    if len(nodes) < 2:
        raise ValueError("Lexicon contains no root node")

    MAX_WORDS = 1_000_000
    MAX_WORD_LEN = 64
    MAX_STEPS = num_nodes * 4 + 100

    root_child = nodes[1] & 0x3FFFFF
    if root_child >= num_nodes:
        raise ValueError(f"Corrupt .lxd: root child index {root_child} out of bounds ({num_nodes})")

    words: list[str] = []
    stack: list[tuple[int, str]] = [(root_child, "")]
    visited_lists: set[int] = set()
    steps = 0

    while stack:
        idx, prefix = stack.pop()
        if idx == 0:
            continue
        if idx >= num_nodes:
            raise ValueError(f"Corrupt .lxd: node index {idx} out of bounds ({num_nodes})")
        if len(prefix) >= MAX_WORD_LEN:
            raise ValueError("Corrupt .lxd: maximum word length exceeded")
        # Guard against sibling-list cycles (DAWG child lists can be shared across prefixes,
        # so track depth via prefix length and total step budget rather than banning DAG reuse).
        i = idx
        list_count = 0
        children: list[tuple[int, str]] = []
        while True:
            steps += 1
            list_count += 1
            if steps > MAX_STEPS or list_count > 64 or i >= num_nodes:
                raise ValueError("Corrupt .lxd: invalid sibling list or cycle detected")
            v = nodes[i]
            ch_code = (v >> 22) & 0x7F
            is_word = bool(v & 0x40000000)
            is_last = bool(v & 0x80000000)
            nxt = v & 0x3FFFFF
            if nxt >= num_nodes:
                raise ValueError(f"Corrupt .lxd: child index {nxt} out of bounds ({num_nodes})")
            if 65 <= ch_code <= 90:
                w = prefix + chr(ch_code)
                if is_word:
                    words.append(w)
                    if len(words) > MAX_WORDS:
                        raise ValueError("Corrupt .lxd: maximum word count exceeded")
                if nxt:
                    children.append((nxt, w))
            if is_last:
                break
            i += 1
        for child in reversed(children):
            stack.append(child)
    del visited_lists

    if not words:
        raise ValueError("Decoded .lxd contains no valid A-Z words.")

    words.sort()
    meta = {
        "name": name,
        "date": date,
        "nodes": num_nodes,
        "expected_words": expected_words,
        "decoded_words": len(words),
    }
    return meta, words


def main() -> None:
    parser = argparse.ArgumentParser(description="Decode a LeXpert .lxd lexicon file.")
    parser.add_argument("input", help="Path to input .lxd file (e.g., UKNA.lxd)")
    parser.add_argument("output", help="Path to output plain-text word list")
    args = parser.parse_args()

    meta, words = decode_lxd(args.input)
    out_path = Path(args.output)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text("\n".join(words) + "\n", encoding="utf-8")
    print(
        f"Decoded {meta['decoded_words']} words "
        f"(header expected {meta['expected_words']}) "
        f"from '{meta['name']}' ({meta['date']}) -> {out_path}"
    )


if __name__ == "__main__":
    main()
