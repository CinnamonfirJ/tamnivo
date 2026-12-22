# Tamnivo

A night crew that clears safe SonarQube tech debt while its owner sleeps. It reads live
issues, picks only safe ones, hands each fix to the Tirion coding agent, re-checks the
quality gate, and leaves an honest morning report.

## Required tools
- Omega orchestrates the run: `@future-agi/omega-core` workflows with checkpoints, and
  `@future-agi/omega-memory` for what the crew remembers between nights. Read the installed
  packages in `node_modules` for their real APIs; do not guess them.
- Tirion writes every fix, called headless as a child process (`tirion --prompt ...`).
  Check `tirion --help` for flags and exit codes; exit 75 means the provider was unreachable.
- SonarQube Cloud supplies the issues and the quality gate.
- TypeScript run directly by Node 22.18+, tests with `node --test`. Windows must work.

## Crew
Only Tirion uses a model. The other roles are plain deterministic code.
1. Triage: fetch open issues from the SonarQube Cloud API. Keep only MINOR and INFO code
   smells whose rule is on a configurable allow-list. Ship safe defaults for Java,
   TypeScript, JavaScript and Python. Skip test and CI folders.
2. Planner: order the issues and cap how many one night takes.
3. Coder: one Tirion call per issue, naming the file, line, rule and message, and telling
   it to change nothing else.
4. Verifier: reject a diff that is too large or touches other files, run the configured
   check command, commit, run the scanner, and read the quality gate. On any failure revert
   that commit and record why.
5. Reporter: write `morning_report.md` (fixed, skipped with reasons, failed, gate status,
   start and end times, time spent working and time spent waiting) and optionally post it to
   a webhook.

## Behaviour
- A configurable cooldown between issues (default 15 minutes) paces the run and gives the
  gate time to settle. The report states how much of the run was waiting.
- Pull the plug: killing the process at any moment and starting it again continues from the
  saved state. Finished issues are never redone, and a half-made change is discarded.
- State is saved atomically after every step. Two runs cannot share one state.
- Stop after a configurable number of consecutive failures.
- Tamnivo only edits a clone it made itself, never the user's own checkout, and never pushes.
- Secrets come from environment variables (`SONAR_TOKEN`, `TAMNIVO_WEBHOOK_URL`) and are
  never written to logs, state or reports.

## Commands
`prepare` (clone the target), `doctor` (check setup), `triage` (list what would be fixed),
`run` (start or resume), `report`.

## Done means
- `npm test` and `npx tsc --noEmit` pass, including a test that kills a run part way and
  resumes it, using a fake Tirion and a fake SonarQube.
- README.md explains the problem, setup, a 6-hour run, the pull-the-plug test, and states
  only things that are true of this code.
- `docs/DEMO.md` scripts a 3-minute video. `tamnivo.config.example.json`,
  `sonar-project.properties` and a GitHub Actions workflow (test, then SonarQube scan) exist.
- Commit in small steps with git as each part works.
