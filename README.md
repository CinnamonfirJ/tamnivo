# Tamnivo

**Omega coordinates agents, Tirion makes every code change, SonarQube judges it, and nothing merges
unless the gate passes.** Agents can write code but cannot give themselves permission to ship it.

Tamnivo is a night crew for the findings SonarQube collects and nobody gets to. It investigates each
one, decides in plain code how far it may go with it, lets the Tirion coding agent make the change,
checks the result, and leaves an honest morning report.

## Architecture

```mermaid
flowchart TD
  S[SonarQube Cloud<br>issues and hotspots] --> T[Triage and planner<br>code]
  T --> I[Investigator<br>Tirion, read-only]
  I --> P{Policy<br>code, never the model}
  P -->|decline / recommend| R[Morning report]
  P -->|auto / verified / approval| C[Coder<br>Tirion]
  C --> V[Verifier<br>diff rules and your tests]
  V -->|failed: the output goes back| C
  V --> D{Delivery}
  D -->|local| L[Commit in Tamnivo's clone<br>scanner and quality gate]
  D -->|pr| G[Branch and pull request<br>CI and quality gate]
  L -->|failed: the output goes back| C
  G -->|failed: the output goes back| C
  G -->|auto or verified, everything passed,<br>branch protected, autoMerge on| M[Merged]
  G -->|otherwise| H[A human merges]
  L --> R
  M --> R
  H --> R
```

The night is an [Omega](https://docs.futureagi.com/docs/omega/) workflow with a checkpoint after every
step. Only Tirion uses a model. Everything that decides anything is deterministic code.

| Role | What it does |
| --- | --- |
| Triage | Reads every open code smell, bug, vulnerability and security hotspot. Leaves out CI folders, build and analysis settings, and files it cannot find. |
| Planner | Skips what earlier nights already settled, spreads the night across categories and rules, and caps it. |
| Investigator | A read-only Tirion call per issue, answered in JSON: actionable or false positive, testable, confidence, risk, plan, reason. |
| Policy | Turns the issue and the investigation into an authority level. |
| Coder | A Tirion call that makes the change, and corrects it if it fails. Tirion's shell tool is denied. |
| Verifier | Checks the diff, runs your check command, and reads CI and the quality gate. |
| Delivery | Keeps the commit in the clone, or pushes a branch and opens a pull request. Merges only when every condition holds. |
| Reporter | Writes `morning_report.md` and optionally posts it to a webhook. |

## Order of a night

The planner sorts the findings: what it may do most with first, INFO before the rest, then file by file
and bottom-up inside a file. It then takes turns (round-robin): one finding from each category (the
`policy` keys below, so the authority levels are mixed), and each time a category has its turn, the next
of its rules. Inside a category and rule the sorted order is kept.

At most `maxPerRule` (3) findings of one rule, and `maxIssues` findings in all, are planned. The rest
are listed as skipped. What earlier nights settled is left out before the turns are taken.

## Risk policy

| Issue | `policy` key | Authority |
| --- | --- | --- |
| MINOR or INFO code smell | `minorSmell` | `auto`: may merge once every check passes |
| MAJOR code smell | `majorSmell` | `verified`: needs tests and verification |
| CRITICAL or BLOCKER code smell | `severeSmell` | `approval` |
| Code smell in test code | `testCode` | `verified` |
| Bug | `bug` | `verified`; a test showing the bug is required |
| CRITICAL or BLOCKER bug | `severeBug` | `approval`: opens the pull request, a human merges |
| Vulnerability | `vulnerability` | `approval`: explains and proposes, a human merges |
| Security hotspot | `hotspot` | `recommend`: reviewed in the report, never edited |

The investigation and the size of the change can only **lower** authority:

| Finding | Authority becomes at most |
| --- | --- |
| False positive, or confidence below `minConfidence` | `decline`: recorded with the reason, never edited |
| Change estimated above `maxChangedLines` | `recommend` |
| Risk rated high, or a bug that cannot be tested | `approval` |
| Risk rated medium, or more than `autoMaxLines` changed | `verified` |

The `policy` setting can only make a row more cautious, for example
`"policy": { "vulnerability": "recommend" }`. Asking for more authority is refused.

## What a change has to pass

1. **The diff.** Only the issue's file; above `auto`, also test source files (never `conftest.py`).
   No deleted or replaced files, no suppressions (`NOSONAR`, `@SuppressWarnings`, `noqa`, …), no CI,
   build or analysis settings. A test or assertion that is deleted, skipped or weakened is rejected.
   At most `maxChangedLines` in the source file and `maxTestLines` in tests.
2. **Tests.** `verified` needs a test that belongs to the file. A testable bug needs a new or extended
   test, and Tamnivo runs it again without the fix: it has to fail there.
3. **Your check command**, with `{tests}` replaced by the related test classes.
4. **The quality gate**, plus, with pull requests, every check on that commit.

A failed check or gate, or a missing test, goes back to Tirion with the output, up to `maxAttempts`
(2) attempts. Then the change is rejected, undone and recorded. A broken diff rule is rejected at once.

## Requirements

- Node.js 22.18 or newer, and git.
- Tirion on your `PATH`, already signed in to a model provider. If the provider has no structured
  output (`--output-schema`), the investigation asks for the same JSON in the prompt and validates it.
- A SonarQube Cloud project that already has an analysis, with **Automatic Analysis** off, and a token
  that can analyse it.
- Whatever your project needs to build and test on this machine.
- For pull requests: a GitHub repository with CI that runs the tests and the analysis, and a token.

## Setup

```powershell
npm install
Copy-Item tamnivo.config.example.json tamnivo.config.json   # then edit it
$env:SONAR_TOKEN = "<your token>"
$env:GITHUB_TOKEN = "<your token>"                          # delivery "pr" only
$env:TAMNIVO_WEBHOOK_URL = "<https URL>"                    # optional

node src/cli.ts doctor    # check the setup (the clone check fails until you prepare)
node src/cli.ts prepare   # clone the target into work/clone
node src/cli.ts triage    # see what would be looked at; changes nothing
node src/cli.ts run       # start a night, or resume an interrupted one
node src/cli.ts report    # rewrite the report from the saved state
```

On macOS or Linux use `export SONAR_TOKEN=...` and `cp`. Every command accepts
`--config <path>`; the default is `tamnivo.config.json` in the current folder.

## Delivery

### `local` (default)

Each fix is one commit in `work/clone`, verified by your check command, then the scanner and the
quality gate. A fix that fails is reverted. Nothing is pushed, so nothing is ever merged for you:

```sh
git fetch /path/to/tamnivo/work/clone
git log -p HEAD..FETCH_HEAD
git merge FETCH_HEAD     # or cherry-pick the commits you want
```

**The scanner uploads analyses to your real SonarQube Cloud project** although the commits are not
pushed. Until you merge them, its dashboard can show issues as closed that are still in your
repository.

### `pr`

- One branch `tamnivo/<issue-key>` and one pull request per issue, with the issue, investigation,
  authority and verification in the description. A correction is a new commit on the same branch.
- CI runs the tests and the analysis. Tamnivo uploads nothing itself; it reads the check runs and the
  pull request's quality gate for that exact commit. A missing, pending or unknown result is not a
  pass. **Every** check on the commit is waited for, and any failed one rejects the change.
- A rejected pull request is commented on and closed. Its branch is left for you to inspect or delete.
- Tamnivo merges (squash) only when all of these hold: the authority is `auto` or `verified`,
  `github.autoMerge` is on, the base branch is protected with required status checks, each of them
  succeeded on that exact commit, and the quality gate is OK.
- Only the repository in `target.repository` is ever touched (a fork's parent never is). Tamnivo
  pushes `tamnivo/` branches only, never the base branch and never with force.
- `GITHUB_TOKEN` goes to `git push` and the GitHub API only. Tirion, your check command and the
  scanner do not receive it, and it is removed from everything written.

**Token.** For a public repository, a fine-grained token limited to that repository with *Contents*
and *Pull requests* (read and write), *Commit statuses* and *Administration* (read; to see branch
protection) should do. GitHub offers no *Checks* permission to such tokens, so for a private
repository use a classic token with the `repo` scope.

## Branch protection

Branch protection is what enforces the gate on GitHub, whatever any program does. Set it up on the
base branch before turning `autoMerge` on: **Settings → Branches → Add branch protection rule**.

1. Branch name pattern: the base branch (`master` for the Commons IO fork).
2. **Require status checks to pass before merging**, and add `sonar-gate`. GitHub offers a check only
   after it has run once.
3. **Do not allow bypassing the above settings**, so that it binds administrators too.
4. Leave force pushes and deletion disallowed.

`node src/cli.ts doctor` checks this. Without required status checks, Tamnivo merges nothing.
If you also require approving reviews, GitHub refuses Tamnivo's merges and they wait for you.

## A Maven project: the Commons IO fork

[`tamnivo.commons-io.example.json`](tamnivo.commons-io.example.json) targets
`CinnamonfirJ/commons-io`, whose default branch is `master`.

1. In the fork, enable GitHub Actions (they start disabled on a fork) and copy
   [`templates/sonar-pr.yml`](templates/sonar-pr.yml) to `.github/workflows/sonar-pr.yml`.
2. Add the repository secret `SONAR_TOKEN`. In SonarQube Cloud, turn Automatic Analysis off.
3. Push, let the workflow run once, then protect `master` as above.
4. Install Java 21 and Maven on the machine that runs Tamnivo, then:

```powershell
Copy-Item tamnivo.commons-io.example.json tamnivo.config.json
node src/cli.ts doctor
node src/cli.ts prepare
node src/cli.ts run
```

`autoMerge` is `false` in the example. Read a few pull requests before you turn it on. The fork
inherits upstream's workflows; since every check is waited for, disable the ones you do not want to
block on.

The check command runs only the related tests (`-Dtest={tests}`); CI runs the whole suite. Related
tests are found by file name (`FooTest`, `FooXyzTest`), else by test classes that mention `Foo`.
When there are none, and once before the night starts, the whole suite runs.

## Configuration

The config file, `workDir`, `reportPath` and `runsDir` must be inside the current folder, your home
folder or the temporary folder; anything else is refused.

`workDir`, `reportPath`, `runsDir` and a local `target.repository` are resolved against the config
file's folder. Unknown keys are refused. The earlier `rules` allow-list is gone; the policy replaced
it.

| Key | Default | Meaning |
| --- | --- | --- |
| `target.repository` | required | URL or local path to clone; with `pr`, `https://github.com/<owner>/<name>` |
| `target.branch` | remote default | base branch |
| `sonar.organization`, `sonar.projectKey` | required | your SonarQube Cloud project |
| `sonar.host` | `https://sonarcloud.io` | server address |
| `delivery` | `local` | `local` or `pr` |
| `github.autoMerge` | `false` | merge what the policy allows |
| `github.requiredChecks` | `[]` | checks to wait for, besides those branch protection requires |
| `github.checksTimeoutMinutes` | 60 | how long to wait for CI, per attempt |
| `github.pollSeconds` | 30 | how often to look |
| `checkCommand` | required | run in the clone through the system shell; exit 0 means pass; may contain `{tests}` |
| `checkTimeoutMinutes` | 30 | |
| `policy` | table above | only towards more caution |
| `minConfidence` | 0.7 | below this an issue is declined (0.5 to 1) |
| `autoMaxLines` | 10 | above this a change is not `auto` |
| `maxChangedLines` | 30 | added plus deleted lines allowed in the source file |
| `maxTestLines` | 150 | the same for test files |
| `maxAttempts` | 2 | Tirion attempts per issue |
| `excludeDirs` | `[]` | more folders never touched; CI folders always are excluded |
| `maxIssues` | 20 | most issues in one night (`maxIssues × maxAttempts` at most 1000) |
| `maxPerRule` | 3 | most issues of one rule in one night (1 to 500) |
| `cooldownMinutes` | 15 | pause after each issue that was edited |
| `maxConsecutiveFailures` | 3 | stop the night after this many rejections in a row |
| `tirion.command`, `tirion.timeoutMinutes`, `tirion.extraArgs` | `["tirion"]`, 15, `[]` | how to call Tirion (`extraArgs` can pick a model, for example) |
| `scanner.command`, `scanner.extraArgs`, `scanner.timeoutMinutes` | bundled `@sonar/scan`, `[]`, 30 | how to scan (`local`) |
| `analysisTimeoutMinutes` | 15 | how long to wait for the server to process an analysis (`local`) |
| `unreachableRetries`, `unreachableRetryMinutes` | 3, 5 | retries when Tirion exits 75 |
| `retryFailed` | `false` | look again at what earlier nights rejected or declined |
| `workDir`, `reportPath`, `runsDir` | `work`, `morning_report.md`, `runs` | where state, report and logs go |

## Evidence

- `runs/<start>.log`: a timestamped log of the night, with each agent's decision. A resumed night
  continues the same file.
- `morning_report.md`: **Merged**, **Waiting for approval**, **Rejected by verification**,
  **Declined** and **Recommendations**, plus what was skipped or not attempted, the quality gate, and
  time spent working and waiting. Fixes kept by `local` delivery are listed as waiting for approval.

## A 6-hour run

There is no wall-clock limit. The length of a night is set by the number of issues, the cooldown and
how long each one takes to investigate, fix and check (with `pr`, mostly CI). With the defaults (20
issues, 15-minute cooldown) the cooldowns alone can take 4 h 45 min. Lower `maxIssues` or
`cooldownMinutes` if your tests or CI are slow.

1. Run `doctor`, then `triage`, and read the list.
2. Stop the computer from sleeping (on Windows: `powercfg /change standby-timeout-ac 0`).
3. Start `node src/cli.ts run` before you go to bed.
4. In the morning read `morning_report.md`.

## Pull the plug

Kill Tamnivo at any moment and run `run` again. It continues from the last saved step.

To try it by hand, start a run, wait for the line naming the first issue, and then in a second
PowerShell window:

```powershell
Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
  Where-Object CommandLine -match 'cli\.ts.*run' |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
```

Then run `node src/cli.ts run` again. You should see `resuming the run started ...`.

- A Tirion, check or scanner process left behind by the killed run is killed first.
- A half-made change is thrown away, and finished issues are not done again.
- The interrupted step runs again. If that step was a Tirion call, you pay for it twice.
- With `pr`, no second branch or pull request is opened, and a merge that already happened is noticed.
- A run killed while posting the report posts it again.

`node --test test/resume.test.ts test/pr.test.ts` tests this with stand-ins.

## When it stops

| Situation | Result | Exit code |
| --- | --- | --- |
| Night finished | report written | 0 |
| Check command (or, with `local`, the quality gate) already failing, or too many rejections in a row | stops; report says why | 1 |
| GitHub says no (bad token, another repository) or an unexpected error | paused; `run` continues it | 1 |
| Bad config, wrong usage, another run holds the lock, no clone | nothing is done | 2 |
| Tirion's provider, SonarQube or GitHub unreachable after retries | paused; `run` continues it | 75 |
| Ctrl+C | children stopped; `run` continues it | 130 |

## What it remembers

`work/memory.json` holds each night's outcomes in an Omega memory store. A rejected, declined or
recommended issue is not looked at again (unless `retryFailed`); one that failed only because a tool
or the network did is. A rule with three rejections and no success is left alone. An issue with a
pull request or a commit still waiting is not redone.

Tamnivo keeps the records in Omega's `InMemoryMemoryStore` and saves them itself, because Omega's
`FileMemoryStore` locks with a symlink, which Windows refuses without Developer Mode or
administrator rights.

## Limits

- A passing check and gate do not prove behaviour is unchanged. Review before merging.
- "Has a test" means a test belongs to the file by name or mention, not that it covers the changed
  line. "Fails without the fix" is any failure, including a test that no longer compiles.
- The weakening guard compares test source text. It is not a proof that a test still means the same.
- Model-written code and tests run on your machine as your user and, with `pr`, in your CI. The
  template keeps `SONAR_TOKEN` out of the test step and gives the job a read-only GitHub token. Use
  Tamnivo only on repositories you trust.
- The clone is recognised by a marker file and its default push URL is unusable. Changes to files git
  ignores there are not detected.
- `SONAR_TOKEN` goes to the scanner and the SonarQube API only. Secrets are removed from state,
  memory, report, logs, pull requests and console output.

## Development

```sh
npm test
npx tsc --noEmit
```

The tests use a fake Tirion, a fake scanner, a fake SonarQube and a fake GitHub that accepts real
`git push` over HTTP. They start many processes and take several minutes, especially on Windows.
They do not reach a real SonarQube Cloud project, real GitHub or a Maven build.
[`docs/DEMO.md`](docs/DEMO.md) scripts a 3-minute demo.

## Other tools used

Claude Code wrote the two specs in `docs/`, installed dependencies, added the license file and checked results; it also wrote an earlier prototype that was discarded and that Tirion never saw. Tirion wrote the code, tests and documentation here, using Claude Sonnet 5.5 as its model.
