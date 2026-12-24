# Auto-merge rules: recap

An automated merge check reads this file from the base branch of each pull request opened by an
agent. It runs in shadow mode: it reports "would merge" or "would hand it to a maintainer" and
merges nothing.

No PR can pass here. Every PR goes to a maintainer, for two reasons:

- The repository has no CI. The unit tests in `tests/unit` run only when somebody runs
  `bun run check` by hand. The only check on a PR is a review bot, which runs no tests.
- Recap is installed by cloning this repository, and its hooks run in the user's Claude Code
  sessions. A merge to main starts no build or release, but the next clone or pull gets it.

The rules below refuse every PR on size, on `allow_paths` and on `deny_paths`.

Before this changes, the repository needs a CI workflow that runs the typecheck and the unit tests
on every PR and concludes `success` when they pass. A maintainer can then add that check to
`required_checks`, raise the two size limits, replace the `**` entry in `deny_paths` with the paths
that stay closed, and open a short list in `allow_paths`, starting with documentation.

```yaml
max_changed_lines: 0  # no change is small enough while no tests run on PRs
max_changed_files: 0  # same reason
required_checks: []  # there is no CI check to require; the empty list alone would block nothing
allow_paths: []  # no path can merge without a maintainer
deny_paths:
  - "**"  # every file, including hooks, agent instructions, env files and this file
deny_kinds:
  - new_or_bumped_dependency  # any package.json or lockfile change
  - test_deleted_skipped_or_loosened  # deleted test, added skip/only, or fewer assertion lines
  - expected_value_edited  # a removed or edited assertion line in a test file
  - route_action_added_or_changed  # default pattern; this repository has no routes
  - missing_issue_reference  # PR body must say Refs #n to an issue labelled agent
```
