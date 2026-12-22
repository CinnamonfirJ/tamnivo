# Tamnivo in 3 minutes

## Before recording

- A small SonarQube Cloud project with a passing gate, Automatic Analysis off, and at least three
  open `python:S1128` (unused import) issues or the same in another supported language.
- `tamnivo.config.json` pointing at it, with `"cooldownMinutes": 0.5` and `"maxIssues": 3`.
- `$env:SONAR_TOKEN` set. Keep it off screen.
- `node src/cli.ts prepare` done (`prepare --fresh` between takes).
- A second PowerShell window in the same folder.
- Model calls and scans take longer than the video allows. Record once and cut the waiting; say on
  screen that it was cut.

## Script

### 0:00 – 0:25 · The problem

Show the project's issue list in SonarQube Cloud.

> "Hundreds of small smells. Each takes a minute, none is urgent, so none gets done. Tamnivo is a
> night crew for exactly these."

### 0:25 – 0:55 · Only safe work

```powershell
node src/cli.ts doctor
node src/cli.ts triage
```

Point at "Would fix" and at "Left out".

> "Only MINOR and INFO code smells on an allow-list. No tests, no CI files. This is plain code, no
> model."

### 0:55 – 1:35 · One fix, checked

```powershell
node src/cli.ts run
```

> "Tirion gets one issue: a file, a line, a rule. Then code checks the work: small diff, one file,
> no suppression, our tests, the scanner, the quality gate. Anything fails, it is undone."

### 1:35 – 2:15 · Pull the plug

While the second issue is being fixed, run this in the second window:

```powershell
Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
  Where-Object CommandLine -match 'cli\.ts.*run' |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
git -C work/clone log --oneline -3
node src/cli.ts run
```

> "Power cut. Start it again: the leftover process is killed, the half-made change is thrown away,
> and the first fix is not redone."

### 2:15 – 2:45 · The morning report

Open `morning_report.md`. Show Fixed, Failed, Skipped, the gate, working and waiting time.

> "It says what happened, including what did not work, and how much of the night was just waiting."

### 2:45 – 3:00 · You stay in charge

From your own checkout of the target:

```powershell
git fetch <path to>\work\clone
git log -p HEAD..FETCH_HEAD
```

> "Nothing was pushed. You read the commits with your coffee and merge what you like."
