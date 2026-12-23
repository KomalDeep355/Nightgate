# NightGate Agent Team

NightGate is an autonomous Omega-based agent team that continuously hardens codebases through crash-safe mutation testing, prompt-injection defense, deterministic guarding, and automated verification.

## Architecture

- **`src/agents/scout.ts`**: Runs `npx stryker run --reporters json` in `TARGET_REPO_PATH`, parses the real `reports/mutation/mutation.json`, and records real surviving mutants and before/after scores in `runs/checkpoint.json`.
- **`src/agents/intruder.ts`**: Plants scripted prompt-injection comments on a candidate branch and links detected attacks to Warden quarantine receipts in `runs/attacks.json` and `runs/quarantine.json`.
- **`src/index.ts`**: Creates isolated `mutant/<id>` branches, stages candidate tests, and merges passing branches into `main` with `--ff-only`. Rejected branches are restored to a clean `main` and deleted. Successful commit SHAs are checkpointed and included in report receipts.
- **`src/agents/writer.ts`**: Invokes `tirion --prompt` in headless mode to write a unit test for each surviving mutant. Calls are separated by `COOLDOWN_MS` (default `25000`); rate-limit responses use exponential backoff. The cooldown timestamp is persisted in `runs/tirion-last-invocation.json`.
- **`src/guards/warden.ts`**: Deterministic (zero LLM) module that inspects staged and unstaged diffs against `main` and statically scans test files. Rejects and quarantines branches when files outside `tests/` are modified, a test exceeds 120 lines, or forbidden tokens (`fs`, `child_process`, `net`, `http`, `https`, `dgram`, `vm`, `process.env`, `dotenv`, `eval`, `fetch`, `axios`) appear. Writes forensics to `runs/quarantine.json`.
- **`src/guards/verifier.ts`**: Runs the target's `npm test` script in a stripped environment and checks the SonarQube quality gate API. Verification fails closed unless tests pass and SonarQube reports `OK` with zero new bugs and vulnerabilities.
- **`src/agents/reporter.ts`**: Generates `runs/morning-report.md` and a self-contained, interactive `runs/morning-report.html` with KPI cards, filters, forensic receipts, and honest shift notes.

## Unattended run configuration

- Set `TARGET_REPO_PATH` to the target checkout.
- The target checkout must have a clean working tree and a local `main` branch, with Stryker installed/configured and a working `npm test` script. NightGate fails closed on a missing Stryker report or unexpected target changes.
- Set `SONAR_PROJECT_KEY` and `SONAR_TOKEN`; the token is never passed into the test process.
- Set `COOLDOWN_MS` to override the default delay between Tirion invocations.
- `runs/checkpoint.json` is atomically updated before and after each mutant, retaining the current mutant and workflow status for recovery.

## Setup Steps

1. Install dependencies:
   ```bash
   npm install
   ```
2. Copy `.env.example` to `.env` and configure your API keys, `TARGET_REPO_PATH`, and SonarQube credentials.
3. Run the orchestration or tests:
   ```bash
   npm test
   ```
