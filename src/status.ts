// The recap's readiness line. The code lives in the recap-note mod's folder because a mod may import
// only files under its own folder; this file makes it part of the recap command too, so the tests
// cover the code the mod runs.
export * from "../mods/recap-note/hooks/status.ts";
