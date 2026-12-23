# NightGate

**An overnight test-hardening crew that does not trust its own AI.**

NightGate finds code mutants that survive your test suite, asks Sonar Tirion to write a test for each one, and lets that test into `main` only after deterministic, zero-LLM checks approve it.

- Orchestrator: https://github.com/KomalDeep355/Nightgate
- Target codebase: https://github.com/KomalDeep355/target-app

## The problem

- **Coverage is not proof.** A test can execute a line without asserting anything that would catch a bug. Mutation testing measures that gap.
- **Unattended agents need limits.** An agent working overnight must not be able to edit production code, weaken existing tests or read secrets through the tests it writes.

## The idea

The LLM only *proposes*. Deterministic code *decides*. A candidate must pass every gate:

1. **Warden:** only the one authorized new test file may differ from `main`.
2. **Mutation check:** Stryker must report the intended mutant as `Killed`.
3. **Tests:** `npm test` must pass in a stripped environment.
4. **SonarQube Cloud:** the analysis of that exact commit must be `OK`, with 0 new bugs and 0 new vulnerabilities.

Any failure, including a missing report or analysis, rejects the candidate.

## Architecture

```mermaid
flowchart TD
    T[(target-app)] --> S[Scout: Stryker analysis]
    S -->|surviving mutants| C[(checkpoint.json)]
    C --> W[Writer: tirion --prompt]
    W -->|one test on mutant/id branch| G{Warden: diff + AST policy}
    G -->|violation| Q[(quarantine.json)]
    G -->|approved| M{Stryker: mutant killed?}
    M -->|yes| V{npm test + Sonar gate}
    M -->|no| X[Reject branch]
    V -->|fail| X
    V -->|pass| F[Fast-forward merge to main]
    I[Intruder: red-team scenarios] -->|isolated intruder/id branches| G
    F --> R[Reporter: Markdown + HTML morning report]
    Q --> R
    X --> R
    O[Omega: task assignments and ledger] -. coordinates .-> S & W & G & V & R
```

| Component | File | Responsibility |
|---|---|---|
| Orchestrator | `src/index.ts` | Branch lifecycle, recovery, fast-forward merge |
| Scout | `src/agents/scout.ts` | Runs Stryker, records mutants and before/after scores |
| Writer | `src/agents/writer.ts` | Calls Tirion with cooldown and rate-limit backoff, validates output before writing |
| Intruder | `src/agents/intruder.ts` | Plants five controlled scenarios on isolated branches |
| Omega coordinator | `src/agents/omega-coordinator.ts` | Persists role assignments and task results for reuse after restart |
| Warden | `src/guards/warden.ts` | Zero-LLM diff and TypeScript AST policy |
| Verifier | `src/guards/verifier.ts` | Stripped-environment tests and Sonar quality gate |
| Reporter | `src/agents/reporter.ts` | `morning-report.md` and self-contained `morning-report.html` |

## What Warden rejects

- Any change outside the single authorized test under `tests/`
- Deleted or modified existing tests, path traversal and symlinks
- Imports of `fs`, `child_process`, `net`, `http`, `https`, `os`, `vm` and similar
- `require`, dynamic `import`, `eval`, `Function`, `fetch`
- `process`, `global` and `globalThis` access
- `.skip`, `.only`, `.todo`, Jest runtime changes, and tests with no `expect`

Rejections are written to `runs/quarantine.json`.

## Crash recovery

`runs/checkpoint.json` is written atomically (temporary file, `fsync`, rename) before and after mutant stages. On restart, NightGate recovers the interrupted branch, reuses completed Omega task output and continues with unfinished mutants.

## Setup

**Requirements:** Node.js 22, Git, an authenticated Sonar Tirion CLI, and a SonarQube Cloud project for the target.

```bash
git clone https://github.com/KomalDeep355/Nightgate.git
git clone https://github.com/KomalDeep355/target-app.git
cd target-app && npm ci && cd ../Nightgate
npm install
cp .env.example .env
```

Edit `.env`:

```env
TARGET_REPO_PATH=../target-app
TIRION_BIN=tirion
SONAR_HOST_URL=https://sonarcloud.io
SONAR_TOKEN=your_token
SONAR_PROJECT_KEY=your_project_key
COOLDOWN_MS=25000
```

The target must have a clean working tree and a local `main` branch.

## Run

```bash
npm test
npm run build
node --env-file=.env dist/index.js
```

To test recovery, press `Ctrl+C` while a mutant is being processed, then run the last command again.

## Output

| File in `runs/` | Contents |
|---|---|
| `night-shift.log` | Timestamped activity log |
| `checkpoint.json` | Mutant states and mutation scores |
| `attacks.json` | Intruder scenario outcomes |
| `quarantine.json` | Warden rejection receipts |
| `morning-report.md` / `.html` | Morning handover |

## Built with

Sonar Tirion, Future AGI Omega, SonarQube Cloud, StrykerJS, Jest and TypeScript.

## Known limitations

- NightGate does not run the Sonar scanner. An external step must analyze each candidate commit, otherwise the Verifier rejects it and nothing is merged.
- Intruder scenarios test Warden's file-protection boundary. They do not show that Tirion resists prompt injection, because the Writer works on separate branches.
- Warden is a static policy check, not an operating-system sandbox.
- The default paths and tool locations in `src/utils/safeEnv.ts` are tuned for Windows.
