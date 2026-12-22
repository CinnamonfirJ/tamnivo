# Tamnivo, second stage: controlled autonomy

Tamnivo's backbone: **Omega coordinates agents, Tirion makes every code change, SonarQube
judges it, and nothing merges unless the gate passes.** Agents can write code but cannot
give themselves permission to ship it. Keep what already works (resume, state, redaction,
owned clone, report).

## Risk policy (replaces the severity allow-list)
Read every open issue (code smells, bugs, vulnerabilities) and security hotspots.

1. **Investigate** each candidate with a read-only Tirion call that edits nothing and answers
   in JSON (`--output-schema`): actionable or false positive, can it be reproduced or tested,
   confidence 0 to 1, risk, plan, and the reason.
2. **Decide** in plain deterministic code, never by the model, from issue type, severity,
   main or test code, size of change and the investigation. Authority levels:

| Issue | Authority |
| --- | --- |
| MINOR / INFO code smell | `auto`: may merge once every check passes |
| MAJOR code smell; test-code issues | `verified`: needs tests and verification |
| Bug, reproducible and understood | `verified`; a test showing the bug is required |
| CRITICAL / BLOCKER bug | `approval`: open the pull request, a human merges |
| Vulnerability | `approval`: explain and propose, a human merges |
| Security hotspot | `recommend`: review in the report, never edit |
| False positive or low confidence | `decline`: record why, never edit |

The model may lower authority, never raise it. The policy table is configurable only towards
more caution for vulnerabilities and hotspots. Never edit the gate, the CI workflow, rule
settings, or add suppressions. Deleting or weakening a test or assertion is rejected.

## Failed checks go back to Tirion
If tests or the gate fail, give Tirion the failure output and let it correct the change, up
to `maxAttempts` (default 2). Then reject, revert and record. Each attempt is checkpointed.

## Delivery by pull request (`delivery: "pr"`; keep `"local"` as it is now)
- One branch `tamnivo/<issue-key>` per issue, pushed to the configured GitHub repository,
  one pull request each, with the issue, investigation, authority and verification in it.
- CI on the pull request runs the tests and the SonarQube analysis. In `pr` mode Tamnivo
  uploads no analysis itself. It reads the check runs and the pull request's quality gate.
  A missing, pending or unknown check is not a pass. A correction is a new commit on the branch.
- Merge only for `auto` and `verified`, only if `autoMerge` is on, every required check
  succeeded on that exact commit, the gate is OK, and the base branch is protected with
  required status checks. Branch protection is what enforces this; `doctor` checks it.
- Only ever the configured repository. Never a fork's parent. Never push to the base branch,
  never force-push, never bypass protection.
- `GITHUB_TOKEN` comes from the environment, goes only to git push and the GitHub API, and is
  redacted like the other secrets. Tirion never receives it.

## Target: a Maven Java project (a fork of Apache Commons IO)
- `checkCommand` may contain `{tests}`, replaced with the test classes related to the change,
  so a night does not run the whole suite per fix. CI runs the whole suite.
- Provide `templates/sonar-pr.yml`: a GitHub Actions workflow for that fork (push to the base
  branch and pull requests; Java 21; `mvn verify` with coverage and the SonarQube Cloud Maven
  scanner; `SONAR_TOKEN` secret), and `tamnivo.commons-io.example.json`
  (organization `cinnamonfirj`, project `CinnamonfirJ_commons-io`, repository
  `https://github.com/CinnamonfirJ/commons-io`, default branch: check it, do not assume).

## Evidence
- Every run writes a timestamped log to `runs/<start>.log`, showing each agent's decision.
- The morning report groups results: merged, waiting for approval, rejected by verification,
  declined, recommendations.

## README and demo
- README leads with the architecture above, has a diagram, and documents branch protection.
- A section "Other tools used", stating exactly this: Claude Code wrote the two specs in
  `docs/`, installed dependencies, added the license file and checked results; it also wrote
  an earlier prototype that was discarded and that Tirion never saw. Tirion wrote the code,
  tests and documentation here, using Claude Sonnet 5.5 as its model.
- `docs/DEMO.md` (3 minutes): Tirion building, a fix that passes, a fix blocked by the gate
  and corrected or rejected, and pulling the plug then resuming.

## Done means
`npm test` and `npx tsc --noEmit` pass, with tests using a fake GitHub for: policy levels, a
declined false positive, a failed gate sent back then rejected, no merge without required
checks or branch protection, refusal to target another repository, and kill-and-resume in
`pr` mode without duplicate branches or pull requests. Commit in small steps.
