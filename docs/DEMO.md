# Tamnivo in 3 minutes

## Before recording

- The target fork set up as in the README: workflow, `SONAR_TOKEN` secret, Automatic Analysis off,
  `master` protected with `sonar-gate` required.
- `tamnivo.config.json` with `"delivery": "pr"`, `"cooldownMinutes": 0.5`, `"maxIssues": 3` and
  `github.autoMerge` on. `$env:SONAR_TOKEN` and `$env:GITHUB_TOKEN` set. Keep them off screen.
- `node src/cli.ts prepare` done (`prepare --fresh` between takes).
- For the blocked fix: a custom quality gate that a small change in untested code fails (for example
  coverage on new code, with the exemption for small changes off). If your plan has no custom gate,
  use the stand-in shown in that scene and say on screen that it is one.
- A clip or screenshot of the Tirion session that built Tamnivo.
- A second PowerShell window in the same folder.
- Model calls and CI take longer than the video allows. Record once, cut the waiting, and say on
  screen that it was cut.

## Script

### 0:00 – 0:30 · Tirion building it

Show the Tirion session working on this repository, then `git log --oneline`.

> "Tamnivo was written by Tirion from two short specs. It works through them, runs the tests itself
> and commits as it goes. The same agent is the only thing in Tamnivo that changes code."

### 0:30 – 0:55 · Who decides

```powershell
node src/cli.ts doctor
node src/cli.ts triage
```

Point at branch protection in `doctor` and at the authority column in `triage`.

> "Every finding gets an authority level from plain code. Vulnerabilities wait for a human. Hotspots
> are never edited. The model can lower that, never raise it."

### 0:55 – 1:30 · A fix that passes

```powershell
node src/cli.ts run
```

Show the log lines for investigator, policy, coder and verifier, then the merged pull request.

> "Tirion investigates without editing, then fixes. The tests run, CI runs, SonarQube judges the pull
> request. Only then, on a protected branch, is it merged."

### 1:30 – 2:10 · A fix the gate blocks

Show the second pull request: the failed `sonar-gate` check, then either the correction commit or the
closing comment. In the log, point at `sending the failure back to Tirion`.

> "The gate said no. Tirion gets the output and one more attempt. If it still fails, the pull request
> is closed and the report says why. It cannot merge its way past the gate."

Stand-in, if the gate could not be provoked:

```powershell
node --test --test-name-pattern="failed gate" test/pr.test.ts
```

### 2:10 – 2:45 · Pull the plug

While the next issue is being fixed, run this in the second window:

```powershell
Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
  Where-Object CommandLine -match 'cli\.ts.*run' |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
node src/cli.ts run
```

> "Power cut. Start it again: the leftover process is killed, the half-made change is thrown away,
> and no second branch or pull request appears."

### 2:45 – 3:00 · The morning report

Open `morning_report.md`: Merged, Waiting for approval, Rejected by verification, Declined,
Recommendations.

> "Agents can write code. They cannot give themselves permission to ship it."
