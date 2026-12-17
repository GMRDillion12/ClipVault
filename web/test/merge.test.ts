import { test } from "node:test";
import assert from "node:assert/strict";
import { resolveClip, nextVersion } from "../src/lib/merge.ts";
import { hashText, normalizeServerUrl, kindOf } from "../src/lib/util.ts";
import type { Clip } from "../src/types.ts";

const base: Clip = { id: "id-12345678", content: "a", kind: "TEXT", hash: "h", deviceId: "d1", createdAt: 1, updatedAt: 10, deletedAt: null, favorite: false, dirty: 1 };
const { dirty: _d, ...baseDto } = base;

test("new clip from the server is stored clean", () => {
  const r = resolveClip(undefined, undefined, { ...baseDto, deviceId: "d2" });
  assert.equal(r?.dirty, 0);
  assert.equal(r?.deviceId, "d2");
});

test("pushed clip becomes clean when the server confirms it", () => {
  const r = resolveClip(base, 10, baseDto);
  assert.equal(r?.dirty, 0);
});

test("edit made while the request was in flight stays dirty", () => {
  const edited = { ...base, updatedAt: 20, favorite: true };
  const r = resolveClip(edited, 10, baseDto); // server only has the version from t=10
  assert.equal(r, undefined); // nothing to change locally
  assert.equal(edited.dirty, 1);
});

test("newer server version replaces an older local one", () => {
  const r = resolveClip(base, undefined, { ...baseDto, updatedAt: 99, favorite: true, deviceId: "d2" });
  assert.equal(r?.favorite, true);
  assert.equal(r?.dirty, 0);
});

test("older server version never overwrites newer local work", () => {
  const local = { ...base, updatedAt: 50 };
  assert.equal(resolveClip(local, undefined, { ...baseDto, updatedAt: 40 }), undefined);
});

test("deleted clip from another device becomes a tombstone here", () => {
  const r = resolveClip({ ...base, dirty: 0 }, undefined, { ...baseDto, content: "", deletedAt: 30, updatedAt: 30 });
  assert.equal(r?.deletedAt, 30);
  assert.equal(r?.content, "");
});

test("nextVersion is always newer than the previous one, even with a slow clock", () => {
  assert.equal(nextVersion(1000, 500), 1001);
  assert.equal(nextVersion(1000, 5000), 5000);
});

test("helpers", () => {
  assert.notEqual(hashText("hello"), hashText("hellp"));
  assert.equal(hashText("same"), hashText("same"));
  assert.equal(normalizeServerUrl("clips.example.com/"), "https://clips.example.com");
  assert.equal(normalizeServerUrl("192.168.1.5:8787"), "http://192.168.1.5:8787");
  assert.equal(kindOf("https://x.dev"), "LINK");
  assert.equal(kindOf("const a = () => 1;"), "CODE");
  assert.equal(kindOf("buy milk"), "TEXT");
});
