# NightGate Agent Team

NightGate is an autonomous Omega-based agent team that continuously hardens codebases through crash-safe mutation testing, prompt-injection defense, deterministic guarding, and automated verification.

## Architecture

- **`src/agents/scout.ts`**: Runs `npx stryker run --reporters json` in `TARGET_REPO_PATH`, parses the real `reports/mutation/mutation.json`, and records real surviving mutants and before/after scores in `runs/checkpoint.json`.
- **`src/agents/intruder.ts`**: Runs controlled prompt-injection scenarios one at a time on isolated `intruder/<id>` branches, records actual Warden outcomes, and links detections to quarantine receipts.
- **`src/index.ts`**: Creates isolated `mutant/<id>` branches, stages candidate tests, and merges passing branches into `main` with `--ff-only`. Rejected branches are restored to a clean `main` and deleted. Successful commit SHAs are checkpointed and included in report receipts.
- **`src/agents/writer.ts`**: Invokes `tirion --prompt` to generate one test for a surviving mutant. Calls are separated by `COOLDOWN_MS` (default `25000`); rate-limit responses use bounded exponential backoff. Output is syntax-, test-shape-, and Warden-policy-validated before it is written. Cooldown state and invocation receipts are persisted under `runs/`.
- **`src/agents/omega-coordinator.ts`**: Persists lifecycle assignments and operation outputs in the Omega harness and a local result ledger. Stable task IDs allow completed work to be reused after restart; local Omega processes are not an OS security boundary.
- **`src/guards/warden.ts`**: Deterministic (zero LLM) module that inspects staged, unstaged, branch, and untracked changes against `main`. It permits only the explicitly authorized new test and statically rejects dangerous imports/APIs, environment/global access, disabled tests, and tests without runnable assertions. Writes forensics to `runs/quarantine.json`.
- **`src/guards/verifier.ts`**: Runs the target's `npm test` script in a stripped environment and checks the SonarQube quality gate for the latest analysis. Candidate verification requires that analysis SCM revision match the candidate commit, with `OK` and zero new bugs/vulnerabilities.
- **`src/agents/reporter.ts`**: Generates `runs/morning-report.md` and a self-contained, interactive `runs/morning-report.html` with KPI cards, filters, forensic receipts, and honest shift notes.

## Unattended run configuration

- Set `TARGET_REPO_PATH` to the target checkout.
- The target checkout must have a clean working tree and a local `main` branch, with Stryker installed/configured and a working `npm test` script. NightGate fails closed on a missing Stryker report or unexpected target changes.
- Set `SONAR_PROJECT_KEY` and `SONAR_TOKEN`; the token is never passed into the test process.
- Set `COOLDOWN_MS` to override the default delay between Tirion invocations.
- `runs/checkpoint.json` is atomically updated before and after mutant stages, retaining the active mutant and workflow status for recovery. Omega task output is in `runs/omega/task-results.json`.
- The candidate test must kill its intended Stryker mutant before stripped tests, Sonar verification, and the fast-forward merge can proceed.
- Intruder scenarios require one of the supported target files listed in `src/agents/intruder.ts`; unsupported scenarios are recorded as skipped rather than reported as blocked.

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
