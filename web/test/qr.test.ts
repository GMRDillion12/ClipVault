import { test } from "node:test";
import assert from "node:assert/strict";
import { qrMatrix, qrPath } from "../src/lib/qr.ts";
import { parsePairLink } from "../src/lib/util.ts";

const link = "https://clips.example.com/?pair=ABCD2345&server=https%3A%2F%2Fclips.example.com";

test("size grows with the text and matches the QR version formula", () => {
  assert.equal(qrMatrix("A").length, 21); // version 1
  assert.equal(qrMatrix("x".repeat(15)).length, 25); // version 2
  assert.equal(qrMatrix(link).length, 17 + 4 * 5); // a pair link fits version 5
  assert.equal(qrMatrix("v".repeat(213)).length, 57); // version 10, the maximum here
  assert.throws(() => qrMatrix("v".repeat(214)), /too long/);
});

test("has the three finder squares, timing lines and the dark module", () => {
  const m = qrMatrix(link);
  const n = m.length;
  for (const [x0, y0] of [[0, 0], [n - 7, 0], [0, n - 7]]) {
    for (let d = 0; d < 7; d++) {
      assert.ok(m[y0][x0 + d] && m[y0 + 6][x0 + d] && m[y0 + d][x0] && m[y0 + d][x0 + 6]); // outer ring
    }
    assert.ok(m[y0 + 3][x0 + 3] && !m[y0 + 1][x0 + 1]); // dark centre, light inner ring
  }
  for (let i = 8; i < n - 8; i++) assert.equal(m[6][i], i % 2 === 0); // timing
  assert.ok(m[n - 8][8]); // always-dark module
});

test("same text gives the same code; different text gives a different one", () => {
  assert.deepEqual(qrMatrix(link), qrMatrix(link));
  assert.notDeepEqual(qrMatrix(link), qrMatrix(link.replace("ABCD", "ABCE")));
});

test("svg path covers exactly the dark modules", () => {
  const m = qrMatrix("hello");
  const dark = m.flat().filter(Boolean).length;
  const area = [...qrPath(m).matchAll(/h(\d+)v1/g)].reduce((sum, x) => sum + Number(x[1]), 0);
  assert.equal(area, dark);
});

test("pair link parsing", () => {
  assert.deepEqual(parsePairLink(link), { code: "ABCD2345", server: "https://clips.example.com" });
  assert.deepEqual(parsePairLink("https://x.dev/?pair=abcd2345"), { code: "ABCD2345", server: "" });
  assert.equal(parsePairLink("https://x.dev/?pair=bad!"), null);
  assert.equal(parsePairLink("hello"), null);
  assert.equal(parsePairLink("https://x.dev/"), null);
});
