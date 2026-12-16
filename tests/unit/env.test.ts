import "../setup.ts"; // first: isolates the test from live data and real CLIs, from any directory
import { expect, test } from "bun:test";
import { dataDir } from "../../src/env.ts";

const HOME = "/home/u";

test("data dir: RECAP_DIR when set", () => {
  expect(dataDir({ RECAP_DIR: "/x" }, HOME)).toBe("/x");
});

test("data dir: an empty RECAP_DIR is treated as unset", () => {
  expect(dataDir({ RECAP_DIR: "" }, HOME)).toBe("/home/u/.cache/recap");
});

test("data dir: ~/.cache/recap by default", () => {
  expect(dataDir({}, HOME)).toBe("/home/u/.cache/recap");
});

test("arm keeps the skim hash so live chains stay in their arm", async () => {
  const { arm } = await import("../../src/state.ts");
  const roots = ["a", "b", "c", "d", "e", "f"];
  const { createHash } = await import("node:crypto");
  const expected = roots.map((r) => (createHash("sha256").update(`handoff:${r}`).digest()[0]! % 2 === 0 ? "clear" : "control"));
  expect(roots.map((r) => arm(r, { RECAP_SPLIT: "1" }))).toEqual(expected);
  expect(new Set(expected).size).toBe(2);
  expect(arm("a", {})).toBe("clear");
});
