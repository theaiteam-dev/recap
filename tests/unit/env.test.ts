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

test("data dir: ~/.cache/recap when it exists, even if the old one does too", () => {
  expect(dataDir({}, HOME, only(NEW, OLD))).toBe(NEW);
});

test("data dir: the old ~/.cache/skim-handoff in place when only it exists", () => {
  expect(dataDir({}, HOME, only(OLD))).toBe(OLD);
});

test("data dir: ~/.cache/recap when neither exists", () => {
  expect(dataDir({}, HOME, only())).toBe(NEW);
});

test("data dir: an empty RECAP_DIR is treated as unset", () => {
  expect(dataDir({ RECAP_DIR: "" }, HOME, only(OLD))).toBe(OLD);
});
