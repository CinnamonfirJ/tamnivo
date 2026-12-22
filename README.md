# Tamnivo

A night crew that clears safe SonarQube tech debt while its owner sleeps.

## The problem

Projects collect hundreds of small code smells: unused imports, stray semicolons, redundant
parentheses. Each is easy to fix and never urgent, so they stay. Handing them to a coding agent
without supervision is risky: it can edit more than you asked, break the build, or report success
it did not achieve.

Tamnivo takes only the low-risk issues, gives them to the Tirion coding agent one at a time, checks every change with plain code, keeps what passes, undoes what does not, and
writes down what happened.

## The crew

Only Tirion uses a model. The other roles are deterministic code, run as an
[Omega](https://docs.futureagi.com/docs/omega/) workflow with a checkpoint after every step.

| Role | What it does |
| --- | --- |
| Triage | Reads open issues from SonarQube Cloud. Keeps MINOR and INFO code smells whose rule is on the allow-list. Skips test and CI files. |
| Planner | Orders them (INFO first, then file by file, bottom-up) and caps the night. Skips what earlier nights showed to be hopeless. |
| Coder | One headless `tirion --prompt` call per issue, naming file, line, rule and message. Tirion's shell tool is denied. |
| Verifier | Rejects a diff that is too large, touches another file or only suppresses the warning. Runs your check command, commits, runs the scanner and reads the quality gate. |
| Reporter | Writes `morning_report.md` and optionally posts it to a webhook. |

The default allow-list for Java, TypeScript, JavaScript and Python is in [`src/rules.ts`](src/rules.ts).

## Requirements

- Node.js 22.18 or newer, and git.
- Tirion on your `PATH`, already signed in to a model provider.
- A SonarQube Cloud project that already has an analysis and a passing quality gate, and a token
  that can analyse it. Turn **Automatic Analysis** off for the project, because Tamnivo uploads its
  own analyses.
- Whatever your project needs to build and test on this machine.

## Setup

```powershell
npm install
Copy-Item tamnivo.config.example.json tamnivo.config.json   # then edit it
$env:SONAR_TOKEN = "<your token>"
$env:TAMNIVO_WEBHOOK_URL = "<https URL>"                    # optional

node src/cli.ts doctor    # check the setup (the clone check fails until you prepare)
node src/cli.ts prepare   # clone the target into work/clone
node src/cli.ts triage    # see what would be fixed; changes nothing
node src/cli.ts run       # start a night, or resume an interrupted one
node src/cli.ts report    # rewrite the report from the saved state
```

On macOS or Linux use `export SONAR_TOKEN=...` and `cp`. Every command accepts
`--config <path>`; the default is `tamnivo.config.json` in the current folder.

### Configuration

`workDir`, `reportPath` and a local `target.repository` are resolved against the config file's
folder. Unknown keys are refused.

| Key | Default | Meaning |
| --- | --- | --- |
| `target.repository` | required | URL or local path to clone |
| `target.branch` | remote default | branch to clone |
| `sonar.organization`, `sonar.projectKey` | required | your SonarQube Cloud project |
| `sonar.host` | `https://sonarcloud.io` | server address |
| `checkCommand` | required | run in the clone through the system shell; exit 0 means pass |
| `checkTimeoutMinutes` | 30 | |
| `rules.java`, `rules.typescript`, `rules.javascript`, `rules.python` | `src/rules.ts` | replaces that language's allow-list |
| `excludeDirs` | test and CI folders | folder names never touched; replaces the default list |
| `maxIssues` | 20 | most issues in one night |
| `cooldownMinutes` | 15 | pause after each attempted issue |
| `maxConsecutiveFailures` | 3 | stop the night after this many failures in a row |
| `maxChangedLines` | 30 | added plus deleted lines allowed per fix |
| `tirion.command`, `tirion.timeoutMinutes`, `tirion.extraArgs` | `["tirion"]`, 15, `[]` | how to call Tirion (`extraArgs` can pick a model, for example) |
| `scanner.command`, `scanner.extraArgs`, `scanner.timeoutMinutes` | bundled `@sonar/scan`, `[]`, 30 | how to scan |
| `analysisTimeoutMinutes` | 15 | how long to wait for the server to process an analysis |
| `unreachableRetries`, `unreachableRetryMinutes` | 3, 5 | retries when Tirion exits 75 |
| `retryFailed` | `false` | try issues that failed on earlier nights again |
| `workDir`, `reportPath` | `work`, `morning_report.md` | where state and the report go |

The scanner runs in the clone, so it reads the target's own `sonar-project.properties`. Put any
extra settings your language needs there or in `scanner.extraArgs`.

## A 6-hour run

There is no wall-clock limit. The length of a night is set by the number of issues, the cooldown
and how long each fix takes to check.

With the defaults (20 issues, 15-minute cooldown) there are 19 cooldowns, 4 h 45 min in total.
That leaves 75 minutes of a 6-hour night for work, under 4 minutes per issue for Tirion, your
check command, the scanner and the server. If your tests are slower, lower `maxIssues` or
`cooldownMinutes`.

1. Run `doctor`, then `triage`, and read the list.
2. Stop the computer from sleeping (on Windows: `powercfg /change standby-timeout-ac 0`).
3. Start `node src/cli.ts run` before you go to bed.
4. In the morning read `morning_report.md`. It lists what was fixed, skipped (with reasons) and
   failed, the quality gate, start and end times, and time spent working and waiting.

### Taking the fixes

Each fix is one commit in `work/clone`. Nothing is pushed. From your own checkout:

```sh
git fetch /path/to/tamnivo/work/clone
git log -p HEAD..FETCH_HEAD
git merge FETCH_HEAD     # or cherry-pick the commits you want
```

The clone is not updated from your repository on later nights. To start from your newest code, take
the fixes you want first, then run `node src/cli.ts prepare --fresh`, which deletes the clone and
the saved run. The crew's memory of past outcomes is kept.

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
- The interrupted step runs again. If that step was the Tirion call, you pay for it twice.
- A run killed while posting the report posts it again.
- A cooldown that was cut off is finished, not skipped.

The same is tested automatically with a fake Tirion and a fake SonarQube:

```sh
node --test test/resume.test.ts
```

## When it stops

| Situation | Result | Exit code |
| --- | --- | --- |
| Night finished | report written | 0 |
| Check command or quality gate already failing, or too many failures in a row | stops; report says why | 1 |
| Unexpected error | paused; `run` continues it | 1 |
| Bad config, wrong usage, another run holds the lock, no clone | nothing is done | 2 |
| Tirion's provider or SonarQube unreachable after retries | paused; `run` continues it | 75 |
| Ctrl+C | children stopped; `run` continues it | 130 |

If SonarQube cannot be reached while verifying a fix (scanner or gate), that fix is reverted and
reported as failed. It will be tried again on a later night.

## What it remembers

`work/memory.json` holds each night's outcomes in an Omega memory store. An issue whose change was
rejected, failed the check or failed the gate is not retried (unless `retryFailed`). A rule with
three such failures and no success is left alone. A fix still waiting in the clone is not redone.

Tamnivo keeps the records in Omega's `InMemoryMemoryStore` and saves them itself, because Omega's
`FileMemoryStore` locks with a symlink, which Windows refuses without Developer Mode or
administrator rights.

## Safety, and its limits

- Tamnivo edits only the clone it made, which it recognises by a marker file. The clone's push URL
  is set to an unusable address and Tamnivo never runs `git push`.
- **Analyses are uploaded to your real SonarQube Cloud project** although the commits are not
  pushed. Until you merge them, the project's dashboard can show issues as closed that are still in
  your repository. A later analysis of your own code reopens them.
- `SONAR_TOKEN` is given to the scanner and the SonarQube API only. Tirion, git and the check
  command do not receive it or `TAMNIVO_WEBHOOK_URL`. Both values are removed from state, memory,
  report and console output.
- The diff check sees what git sees. Changes to ignored files in the clone are not detected.
- Your check command and the target's code run on your machine as your user. Use Tamnivo only on
  repositories you trust.
- A passing check and gate do not prove behaviour is unchanged. Review the commits before merging.

## Development

```sh
npm test
npx tsc --noEmit
```

The tests use a fake Tirion, a fake scanner and a fake SonarQube. The full run against a real
SonarQube Cloud project has not been part of them. [`docs/DEMO.md`](docs/DEMO.md) scripts a
3-minute demo.
