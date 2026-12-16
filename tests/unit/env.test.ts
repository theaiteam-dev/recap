import "../setup.ts"; // first: isolates the test from live data and real CLIs, from any directory
import { expect, test } from "bun:test";
import { dataDir, setting } from "../../src/env.ts";

test("setting reads RECAP_<name> first", () => {
  expect(setting("SIZE", { RECAP_SIZE: "150000", SKIM_HANDOFF_SIZE: "90000" })).toBe("150000");
});

test("setting falls back to SKIM_HANDOFF_<name> when RECAP_<name> is unset", () => {
  expect(setting("AUTOCLEAR", { SKIM_HANDOFF_AUTOCLEAR: "1" })).toBe("1");
});

test("setting keeps an empty RECAP_<name> rather than falling back", () => {
  expect(setting("SPLIT", { RECAP_SPLIT: "", SKIM_HANDOFF_SPLIT: "1" })).toBe("");
});

test("setting is undefined when neither name is set", () => {
  expect(setting("IDLE_MIN", {})).toBeUndefined();
});

const HOME = "/home/u";
const NEW = "/home/u/.cache/recap";
const OLD = "/home/u/.cache/skim-handoff";
const only = (...paths: string[]) => (p: string) => paths.includes(p);

test("data dir: RECAP_DIR wins over everything", () => {
  expect(dataDir({ RECAP_DIR: "/x", SKIM_HANDOFF_DIR: "/y" }, HOME, only(NEW, OLD))).toBe("/x");
});

test("data dir: SKIM_HANDOFF_DIR is used when RECAP_DIR is unset", () => {
  expect(dataDir({ SKIM_HANDOFF_DIR: "/y" }, HOME, only(NEW, OLD))).toBe("/y");
});

test("data dir: ~/.cache/recap when it holds data, even if the old one exists too", () => {
  expect(dataDir({}, HOME, only(NEW, `${NEW}/ledger.jsonl`, OLD))).toBe(NEW);
  expect(dataDir({}, HOME, only(NEW, `${NEW}/panes`, OLD))).toBe(NEW);
});

test("data dir: an empty ~/.cache/recap does not hide the old directory's data", () => {
  expect(dataDir({}, HOME, only(NEW, OLD, `${OLD}/ledger.jsonl`, `${OLD}/sessions`))).toBe(OLD);
});

test("data dir: the old ~/.cache/skim-handoff in place when only it exists", () => {
  expect(dataDir({}, HOME, only(OLD))).toBe(OLD);
});

test("data dir: ~/.cache/recap when neither exists", () => {
  expect(dataDir({}, HOME, only())).toBe(NEW);
});

test("data dir: an empty RECAP_DIR is treated as unset", () => {
  expect(dataDir({ RECAP_DIR: "" }, HOME, only(OLD))).toBe(OLD);
  expect(dataDir({ RECAP_DIR: "", SKIM_HANDOFF_DIR: "/y" }, HOME, only(OLD))).toBe("/y");
});

test("arm keeps the skim hash so live chains stay in their arm", async () => {
  const { arm } = await import("../../src/state.ts");
  const roots = ["a", "b", "c", "d", "e", "f"];
  const viaNew = roots.map((r) => arm(r, { RECAP_SPLIT: "1" }));
  const viaOld = roots.map((r) => arm(r, { SKIM_HANDOFF_SPLIT: "1" }));
  const { createHash } = await import("node:crypto");
  const expected = roots.map((r) => (createHash("sha256").update(`handoff:${r}`).digest()[0]! % 2 === 0 ? "clear" : "control"));
  expect(viaNew).toEqual(expected);
  expect(viaOld).toEqual(expected);
  expect(new Set(expected).size).toBe(2);
  expect(arm("a", {})).toBe("clear");
});
