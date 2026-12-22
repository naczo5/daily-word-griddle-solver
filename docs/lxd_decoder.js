/* Pure-JS LeXpert (.lxd) binary lexicon decoder.
 * Runs 100% locally in the browser (no server upload).
 */
(function (root) {
  "use strict";

  function decodeLxdBuffer(arrayBuffer) {
    if (!(arrayBuffer instanceof ArrayBuffer) || arrayBuffer.byteLength < 64) {
      throw new Error("File is too small to be a valid .lxd lexicon.");
    }
    const view = new DataView(arrayBuffer);
    const hdrSize = view.getUint32(0, true);
    const numNodes = view.getUint32(4, true);
    if (hdrSize < 64 || numNodes < 2 || hdrSize + numNodes * 4 !== arrayBuffer.byteLength) {
      throw new Error(
        `Unexpected .lxd layout (hdr=${hdrSize}, nodes=${numNodes}, bytes=${arrayBuffer.byteLength}).`
      );
    }

    const bytes = new Uint8Array(arrayBuffer);
    const readAscii = (start, end) => {
      let s = "";
      for (let i = start; i < end && bytes[i] !== 0; i++) {
        const b = bytes[i];
        s += b >= 32 && b < 127 ? String.fromCharCode(b) : "";
      }
      return s.trim();
    };
    const name = readAscii(8, 40);
    const date = readAscii(40, 60);
    const expectedWords = view.getUint32(60, true);

    const nodes = new Uint32Array(numNodes);
    for (let i = 0; i < numNodes; i++) {
      nodes[i] = view.getUint32(hdrSize + i * 4, true);
    }

    const MAX_WORDS = 1_000_000;
    const MAX_WORD_LEN = 64;
    const MAX_STEPS = numNodes * 4 + 100;

    const rootChild = nodes[1] & 0x3fffff;
    if (rootChild >= numNodes) {
      throw new Error("Corrupt .lxd: root child index out of bounds.");
    }

    const words = [];
    const stackIdx = [rootChild];
    const stackPref = [""];
    let steps = 0;

    while (stackIdx.length > 0) {
      const idx = stackIdx.pop();
      const prefix = stackPref.pop();
      if (idx === 0) continue;
      if (idx >= numNodes) {
        throw new Error("Corrupt .lxd: node index out of bounds.");
      }
      if (prefix.length >= MAX_WORD_LEN) {
        throw new Error("Corrupt .lxd: maximum word length exceeded.");
      }

      let i = idx;
      let listCount = 0;
      const childrenIdx = [];
      const childrenPref = [];
      while (true) {
        steps++;
        listCount++;
        if (steps > MAX_STEPS || listCount > 64 || i >= numNodes) {
          throw new Error("Corrupt .lxd: invalid sibling list or cycle detected.");
        }
        const v = nodes[i];
        const chCode = (v >>> 22) & 0x7f;
        const isWord = (v & 0x40000000) !== 0;
        const isLast = (v & 0x80000000) !== 0;
        const nxt = v & 0x3fffff;
        if (nxt >= numNodes) {
          throw new Error("Corrupt .lxd: child index out of bounds.");
        }
        if (chCode >= 65 && chCode <= 90) {
          const w = prefix + String.fromCharCode(chCode);
          if (isWord) {
            words.push(w);
            if (words.length > MAX_WORDS) {
              throw new Error("Corrupt .lxd: maximum word count exceeded.");
            }
          }
          if (nxt !== 0) {
            childrenIdx.push(nxt);
            childrenPref.push(w);
          }
        }
        if (isLast) break;
        i++;
      }
      for (let c = childrenIdx.length - 1; c >= 0; c--) {
        stackIdx.push(childrenIdx[c]);
        stackPref.push(childrenPref[c]);
      }
    }

    if (words.length === 0) {
      throw new Error("Decoded .lxd contains no valid A-Z words.");
    }
    words.sort();
    return {
      meta: { name, date, nodes: numNodes, expectedWords, decodedWords: words.length },
      words,
    };
  }

  const api = { decodeLxdBuffer };
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  } else {
    root.LxdDecoder = api;
  }
})(typeof self !== "undefined" ? self : globalThis);
