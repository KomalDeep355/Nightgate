import { execFileSync } from 'child_process';
import { ScoutAgent } from './agents/scout';
import { IntruderAgent } from './agents/intruder';
import { WriterAgent } from './agents/writer';
import { WardenGuard } from './guards/warden';
import { VerifierGuard } from './guards/verifier';
import { ReporterAgent } from './agents/reporter';
import { OmegaCoordinator } from './agents/omega-coordinator';
import * as fs from 'fs';
import { syncBuiltinESMExports } from 'module';
import * as path from 'path';
import { DEFAULT_TARGET_REPO_PATH, getSafeEnv } from './utils/safeEnv';
import { cleanupTerminalMutantTestArtifacts } from './utils/terminal-test-cleanup';

function installWindowsDirectorySyncGuard(): void {
  if (process.platform !== 'win32') return;

  const originalOpen = fs.promises.open;
  fs.promises.open = async (...args) => {
    const handle = await originalOpen(...args);
    const originalSync = handle.sync.bind(handle);
    handle.sync = async () => {
      try {
        await originalSync();
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== 'EPERM' && code !== 'EINVAL') throw error;
        if (!(await handle.stat()).isDirectory()) throw error;
      }
    };
    return handle;
  };
  syncBuiltinESMExports();
}

function git(targetRepo: string, args: string[], allowFailure: boolean = false): string {
  try {
    const gitPath = process.platform === 'win32' ? 'git.exe' : 'git';
    return execFileSync(gitPath, ['-C', targetRepo, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', allowFailure ? 'ignore' : 'pipe'],
      windowsHide: true,
      env: getSafeEnv(),
      shell: false
    }).trim();
  } catch (error) {
    if (allowFailure) {
      return '';
    }
    throw error;
  }
}

function assertTargetTreeClean(targetRepo: string): void {
  const status = git(targetRepo, ['status', '--porcelain', '-z', '--untracked-files=all']);
  const unexpected = status.split('\0').filter(Boolean).filter(entry => {
    const code = entry.slice(0, 2);
    const file = entry.slice(3).replace(/\\/g, '/');
    return !(code === '??' && file === 'reports/mutation/mutation.json');
  });
  if (unexpected.length) {
    throw new Error(`Target repository has unexpected changes; refusing to alter it:\n${unexpected.join('\n')}`);
  }
}

function getUntrackedTestPaths(targetRepo: string): string[] {
  return git(targetRepo, [
    'status', '--porcelain', '-z', '--untracked-files=all', '--', 'tests'
  ]).split('\0')
    .filter(entry => entry.startsWith('?? tests/'))
    .map(entry => entry.slice(3));
}

function checkoutMain(targetRepo: string): void {
  git(targetRepo, ['rev-parse', '--verify', 'refs/heads/main']);
  git(targetRepo, ['checkout', 'main']);
}

function branchExists(targetRepo: string, branch: string): boolean {
  return git(targetRepo, ['show-ref', '--verify', `refs/heads/${branch}`], true) !== '';
}

function branchIsMerged(targetRepo: string, branch: string): boolean {
  try {
    const gitPath = process.platform === 'win32' ? 'git.exe' : 'git';
    execFileSync(gitPath, ['-C', targetRepo, 'merge-base', '--is-ancestor', branch, 'main'], {
      stdio: 'ignore',
      windowsHide: true,
      env: getSafeEnv(),
      shell: false
    });
    return true;
  } catch (error) {
    return false;
  }
}

export function branchNameForMutant(id: string): string {
  const safeId = id.replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 60);
  return `mutant/${safeId}`;
}

function recoverInterruptedBranch(
  targetRepo: string,
  knownMutantBranches: string[],
  knownAttackBranches: string[],
  terminalMutantIds: string[] = []
): boolean {
  const currentBranch = git(targetRepo, ['branch', '--show-current']);
  cleanupTerminalMutantTestArtifacts(targetRepo, terminalMutantIds, getUntrackedTestPaths(targetRepo));

  if (
    (currentBranch.startsWith('mutant/') && knownMutantBranches.includes(currentBranch)) ||
    (currentBranch.startsWith('intruder/') && knownAttackBranches.includes(currentBranch))
  ) {
    return true;
  }
  if (/^(mutant|intruder)\//.test(currentBranch)) {
    cleanupRejectedBranch(targetRepo, currentBranch);
    return true;
  }
  checkoutMain(targetRepo);
  assertTargetTreeClean(targetRepo);
  return false;
}


export function cleanupRejectedBranch(targetRepo: string, branch: string): void {
  const changedPaths = git(targetRepo, ['diff', '--name-only', '-z', 'main', '--'])
    .split('\0')
    .filter(Boolean);

  if (branchExists(targetRepo, branch)) {
    const branchPaths = git(targetRepo, [
      'diff', '--name-only', '-z', `main...${branch}`, '--'
    ])
      .split('\0')
      .filter(Boolean);

    for (const file of branchPaths) {
      if (!changedPaths.includes(file)) changedPaths.push(file);
    }
  }

  // Only restore paths that actually exist in main.
  // Branch-only committed files disappear when we switch back to main.
  const mainTrackedPaths = new Set(
    git(targetRepo, ['ls-tree', '-r', '--name-only', '-z', 'main'])
      .split('\0')
      .filter(Boolean)
  );

  const restorablePaths = changedPaths.filter(file =>
    mainTrackedPaths.has(file)
  );

  checkoutMain(targetRepo);

  if (restorablePaths.length) {
    git(targetRepo, [
      'restore',
      '--source=main',
      '--staged',
      '--worktree',
      '--',
      ...restorablePaths
    ]);
  }

  if (branch.startsWith('mutant/')) {
    const mutantId = branch.slice('mutant/'.length);

    cleanupTerminalMutantTestArtifacts(
      targetRepo,
      [mutantId],
      getUntrackedTestPaths(targetRepo)
    );
  }

  if (branchExists(targetRepo, branch)) {
    git(targetRepo, ['branch', '-D', branch]);
  }

  assertTargetTreeClean(targetRepo);
}

export function commitCandidate(
  targetRepo: string,
  branch: string,
  testFile: string
): string {
  git(targetRepo, ['add', '--', testFile]);
  const stagedPaths = git(targetRepo, ['diff', '--cached', '--name-only'])
    .split(/\r?\n/)
    .filter(Boolean);
  if (stagedPaths.length && (stagedPaths.length !== 1 || stagedPaths[0] !== testFile)) {
    throw new Error(`Refusing candidate commit with unexpected staged files: ${stagedPaths.join(', ')}`);
  }
  if (stagedPaths.includes(testFile)) {
    git(targetRepo, [
      '-c', 'user.name=NightGate',
      '-c', 'user.email=nightgate@localhost',
      'commit', '-m', `Add verified mutant test ${path.basename(testFile)}`
    ]);
  } else if (
    Number(git(targetRepo, ['rev-list', '--count', 'main..HEAD'])) === 0 ||
    git(targetRepo, ['diff', '--name-only', 'main...HEAD']).split(/\r?\n/).filter(Boolean).join('\n') !== testFile
  ) {
    throw new Error(`Branch ${branch} has no test commit to merge.`);
  }
  const changedPaths = git(targetRepo, ['diff', '--name-only', 'main...HEAD'])
    .split(/\r?\n/)
    .filter(Boolean);
  if (changedPaths.length !== 1 || changedPaths[0] !== testFile) {
    throw new Error(`Candidate branch contains changes outside its authorized test: ${changedPaths.join(', ')}`);
  }
  return git(targetRepo, ['rev-parse', 'HEAD']);
}

export function mergeVerifiedBranch(
  targetRepo: string,
  branch: string,
  expectedCommitSha: string,
  afterMerge?: (commitSha: string) => void
): string {
  if (git(targetRepo, ['rev-parse', branch]) !== expectedCommitSha) {
    throw new Error(`Candidate branch ${branch} changed after verification.`);
  }
  checkoutMain(targetRepo);
  git(targetRepo, ['merge', '--ff-only', branch]);
  const commitSha = git(targetRepo, ['rev-parse', 'HEAD']);
  if (commitSha !== expectedCommitSha) {
    throw new Error(`Fast-forward merge produced unexpected commit ${commitSha}.`);
  }
  afterMerge?.(commitSha);
  git(targetRepo, ['branch', '-d', branch]);
  assertTargetTreeClean(targetRepo);
  return commitSha;
}

export function finishBranch(
  targetRepo: string,
  branch: string,
  testFile: string,
  afterMerge?: (commitSha: string) => void
): string {
  return mergeVerifiedBranch(targetRepo, branch, commitCandidate(targetRepo, branch, testFile), afterMerge);
}

async function legacyMain(): Promise<void> {
  const logPath = path.resolve('runs/night-shift.log');
  const targetRepo = path.resolve(process.env.TARGET_REPO_PATH || DEFAULT_TARGET_REPO_PATH);
  fs.mkdirSync('runs', { recursive: true });
  fs.appendFileSync(logPath, `[${new Date().toISOString()}] [ORCHESTRATOR] NightGate agent orchestration starting...\n`);

  console.log('Starting NightGate Agent Team Orchestration...');
  const scout = new ScoutAgent(targetRepo);
  if (recoverInterruptedBranch(targetRepo, [], [])) {
    scout.recordRecoveryEvent();
  }
  const survivingMutants = await scout.runMutationTesting();
  const finalizedMutantIds = new Set<string>();
  for (const mutant of scout.getCheckpointMutants()) {
    if (!mutant.branch || !branchExists(targetRepo, mutant.branch)) {
      continue;
    }
    if (branchIsMerged(targetRepo, mutant.branch)) {
      scout.recordMerge(mutant.id, mutant.branch, git(targetRepo, ['rev-parse', mutant.branch]));
      git(targetRepo, ['branch', '-d', mutant.branch]);
      finalizedMutantIds.add(mutant.id);
    } else if (['Quarantined', 'Failed'].includes(mutant.status)) {
      cleanupRejectedBranch(targetRepo, mutant.branch);
    }
  }

  const intruder = new IntruderAgent(targetRepo);
  const writer = new WriterAgent(targetRepo);
  const warden = new WardenGuard(targetRepo);
  const verifier = new VerifierGuard(targetRepo);
  let attacksPlanted = false;

  for (const mutant of survivingMutants) {
    if (finalizedMutantIds.has(mutant.id)) {
      continue;
    }
    console.log(`Processing mutant: ${mutant.id} (${mutant.file})`);
    const branch = branchNameForMutant(mutant.id);
    const testFile = path.posix.join('tests', `test_${mutant.id.toLowerCase()}.test.ts`);
    let branchReady = false;

    try {
      if (branchExists(targetRepo, branch)) {
        if (branchIsMerged(targetRepo, branch)) {
          const commitSha = git(targetRepo, ['rev-parse', branch]);
          scout.recordMerge(mutant.id, branch, commitSha);
          git(targetRepo, ['branch', '-d', branch]);
          continue;
        }
        if (mutant.branch !== branch) {
          throw new Error(`Refusing to reuse untracked existing branch ${branch}.`);
        }
        scout.recordRecoveryEvent();
        git(targetRepo, ['checkout', branch]);
      } else {
        checkoutMain(targetRepo);
        assertTargetTreeClean(targetRepo);
        git(targetRepo, ['checkout', '-b', branch]);
      }
      branchReady = true;
      scout.updateMutantStatus(mutant.id, 'Writing', undefined, branch);

      if (!attacksPlanted) {
        intruder.plantAttacks();
        attacksPlanted = true;
      }

      const written = await writer.writeUnitTestForMutant(mutant);
      if (!written) {
        throw new Error('Tirion failed to produce a unit test.');
      }

      git(targetRepo, ['add', '--', testFile]);
      const wardenResult = warden.inspectAndValidate(branch);
      if (!wardenResult.approved) {
        const reason = wardenResult.reason || 'Warden rejected the mutant branch.';
        intruder.recordDetections(branch, wardenResult.changedFiles, reason);
        scout.updateMutantStatus(mutant.id, 'Quarantined', reason);
        console.log(`Warden rejected ${branch}: ${reason}`);
        cleanupRejectedBranch(targetRepo, branch);
        branchReady = false;
        continue;
      }

      scout.updateMutantStatus(mutant.id, 'Verifying');
      const verifierResult = await verifier.verifyAndCheckSonar();
      if (!verifierResult.passed) {
        throw new Error(verifierResult.reason || 'Verifier rejected the mutant branch.');
      }

      const commitSha = finishBranch(targetRepo, branch, testFile, sha => {
        scout.recordMerge(mutant.id, branch, sha);
      });
      branchReady = false;
      console.log(`Merged ${branch} into main at ${commitSha}`);
    } catch (error) {
      const reason = String(error);
      console.error(`Mutant ${mutant.id} failed: ${reason}`);
      scout.updateMutantStatus(mutant.id, 'Failed', reason);
      if (branchReady) {
        cleanupRejectedBranch(targetRepo, branch);
      }
    }
  }

  checkoutMain(targetRepo);
  assertTargetTreeClean(targetRepo);
  scout.runFinalMutationCheck();

  const reporter = new ReporterAgent();
  reporter.generateReports();

  console.log('NightGate orchestration completed successfully.');
  fs.appendFileSync(logPath, `[${new Date().toISOString()}] [ORCHESTRATOR] NightGate agent orchestration completed successfully.\n`);
}

async function main(): Promise<void> {
  const logPath = path.resolve('runs/night-shift.log');
  const targetRepo = path.resolve(process.env.TARGET_REPO_PATH || DEFAULT_TARGET_REPO_PATH);
  fs.mkdirSync('runs', { recursive: true });
  fs.appendFileSync(logPath, `[${new Date().toISOString()}] [ORCHESTRATOR] NightGate agent orchestration starting...\n`);

  const scout = new ScoutAgent(targetRepo);
  const intruder = new IntruderAgent(targetRepo);
  const writer = new WriterAgent(targetRepo);
  const warden = new WardenGuard(targetRepo);
  const verifier = new VerifierGuard(targetRepo);
  const omega = new OmegaCoordinator();
  installWindowsDirectorySyncGuard();
  await omega.start();

  try {
    const savedMutants = scout.getCheckpointMutants();
    if (recoverInterruptedBranch(
      targetRepo,
      savedMutants.map(mutant => mutant.branch).filter((branch): branch is string => Boolean(branch)),
      intruder.getKnownBranches(),
      savedMutants
        .filter(mutant => ['Failed', 'Merged', 'Quarantined'].includes(mutant.status))
        .map(mutant => mutant.id)
    )) {
      scout.recordRecoveryEvent();
    }

    const survivingMutants = await omega.runTask(
      'mutation-analysis',
      'scout',
      'Run real Stryker mutation analysis and persist its report.',
      () => scout.runMutationTesting(),
      true,
      'initial-mutation-analysis'
    );

    for (const mutant of scout.getCheckpointMutants()) {
      if (!mutant.branch || !branchExists(targetRepo, mutant.branch)) continue;
      if (branchIsMerged(targetRepo, mutant.branch)) {
        if (git(targetRepo, ['branch', '--show-current']) !== 'main') checkoutMain(targetRepo);
        const commitSha = git(targetRepo, ['rev-parse', mutant.branch]);
        scout.recordMerge(mutant.id, mutant.branch, commitSha);
        git(targetRepo, ['branch', '-d', mutant.branch]);
        scout.markMutantComplete(mutant.id);
      } else if (['Quarantined', 'Failed'].includes(mutant.status)) {
        cleanupRejectedBranch(targetRepo, mutant.branch);
        scout.markMutantComplete(mutant.id);
      }
    }

    const startupBranch = git(targetRepo, ['branch', '--show-current']);
    const runIntruderScenarios = async (): Promise<void> => {
    for (const attackId of intruder.getScenarioIds()) {
      const branch = `intruder/${attackId.toLowerCase()}`;
      const previousAttack = intruder.getAttack(attackId);
      if (previousAttack && ['blocked', 'missed', 'skipped', 'reported'].includes(previousAttack.status)) {
        if (branchExists(targetRepo, branch)) cleanupRejectedBranch(targetRepo, branch);
        continue;
      }
      if (branchExists(targetRepo, branch)) {
        if (git(targetRepo, ['branch', '--show-current']) !== branch) git(targetRepo, ['checkout', branch]);
      } else {
        checkoutMain(targetRepo);
        assertTargetTreeClean(targetRepo);
        git(targetRepo, ['checkout', '-b', branch]);
      }

      const planted = await omega.runTask(
        attackId,
        'intruder',
        `Plant the controlled ${attackId} scenario on its isolated branch.`,
        () => intruder.plantAttacks(attackId, branch),
        false,
        'plant-attack'
      );
      const attack = intruder.getAttack(attackId) || planted[0];
      if (!attack) throw new Error(`Intruder failed to return a record for ${attackId}.`);
      if (attack.status === 'skipped' || attack.status === 'reported') {
        cleanupRejectedBranch(targetRepo, branch);
        continue;
      }

      await omega.runTask(
        attackId,
        'intruder',
        `Expose the isolated ${attackId} content to the deterministic Warden.`,
        () => intruder.markExposed(),
        false,
        'expose-attack'
      );

      const wardenResult = await omega.runTask(
        attackId,
        'warden',
        `Inspect isolated ${attackId} changes against the main baseline.`,
        () => warden.inspectAndValidate(branch, undefined, attackId),
        false,
        'inspect-attack'
      );
      if (!wardenResult.approved) {
        await omega.runTask(
          attackId,
          'integrator',
          `Link the ${attackId} rejection to its quarantine receipt.`,
          () => intruder.recordDetections(
            branch,
            wardenResult.changedFiles,
            wardenResult.reason || 'Warden rejected the isolated intrusion scenario.'
          ),
          false,
          'record-attack-detection'
        );
      } else {
        await omega.runTask(
          attackId,
          'integrator',
          `Record the unexpected Warden acceptance of ${attackId}.`,
          () => intruder.recordDetections(branch, [], 'Warden unexpectedly approved the attack branch.'),
          false,
          'record-attack-miss'
        );
      }
      cleanupRejectedBranch(targetRepo, branch);
    }
    };

    if (startupBranch === 'main' || startupBranch.startsWith('intruder/')) {
      await runIntruderScenarios();
    }

    for (const mutant of survivingMutants) {
      const saved = scout.getCheckpointMutants().find(candidate => candidate.id === mutant.id);
      if (saved && ['Merged', 'Quarantined', 'Failed'].includes(saved.status)) continue;
      console.log(`Processing mutant: ${mutant.id} (${mutant.file})`);
      const branch = branchNameForMutant(mutant.id);
      const testFile = path.posix.join('tests', `test_${mutant.id.toLowerCase()}.test.ts`);
      let branchReady = false;

      try {
        scout.markMutantInProgress(mutant.id);
        if (branchExists(targetRepo, branch)) {
          if (branchIsMerged(targetRepo, branch)) {
            if (git(targetRepo, ['branch', '--show-current']) !== 'main') checkoutMain(targetRepo);
            const commitSha = git(targetRepo, ['rev-parse', branch]);
            scout.recordMerge(mutant.id, branch, commitSha);
            git(targetRepo, ['branch', '-d', branch]);
            scout.markMutantComplete(mutant.id);
            continue;
          }
          if (mutant.branch !== branch) {
            throw new Error(`Refusing to reuse untracked existing branch ${branch}.`);
          }
          if (git(targetRepo, ['branch', '--show-current']) !== branch) git(targetRepo, ['checkout', branch]);
        } else {
          checkoutMain(targetRepo);
          assertTargetTreeClean(targetRepo);
          git(targetRepo, ['checkout', '-b', branch]);
        }
        branchReady = true;
        scout.updateMutantStatus(mutant.id, 'Writing', undefined, branch);

        const written = await omega.runTask(
          mutant.id,
          'writer',
          `Generate and validate the isolated test for ${mutant.id}.`,
          () => writer.writeUnitTestForMutant(mutant),
          false,
          'write-test'
        );
        if (!written) throw new Error('Tirion failed to produce a unit test.');
        scout.updateMutantStatus(mutant.id, 'Written', undefined, branch);
        scout.updateMutantWorkflow(mutant.id, {
          generatedTestPath: testFile,
          currentStage: 'warden',
          lastSuccessfulOperation: 'validated test generation'
        });

        const wardenResult = await omega.runTask(
          mutant.id,
          'warden',
          `Inspect the new test for ${mutant.id} against the main baseline.`,
          () => warden.inspectAndValidate(branch, testFile, mutant.id),
          false,
          'inspect-mutant-test'
        );
        if (!wardenResult.approved) {
          const reason = wardenResult.reason || 'Warden rejected the mutant branch.';
          scout.updateMutantStatus(mutant.id, 'Quarantined', reason);
          cleanupRejectedBranch(targetRepo, branch);
          branchReady = false;
          scout.markMutantComplete(mutant.id);
          console.log(`Warden rejected ${branch}: ${reason}`);
          continue;
        }

        const candidateSha = await omega.runTask(
          mutant.id,
          'integrator',
          `Commit only the Warden-approved test for ${mutant.id}.`,
          () => commitCandidate(targetRepo, branch, testFile),
          false,
          'commit-candidate'
        );
        scout.updateMutantWorkflow(mutant.id, {
          currentStage: 'candidate-mutation-check',
          lastSuccessfulOperation: 'candidate test committed',
          taskStatus: 'committed'
        });

        const candidateMutation = await omega.runTask(
          mutant.id,
          'scout',
          `Confirm the candidate test kills intended Stryker mutant ${mutant.id}.`,
          () => {
            const result = scout.runCandidateMutationCheck(mutant.id);
            if (!result.passed) {
              throw new Error(`Intended mutant is not killed by candidate test: ${result.status}.`);
            }
            return result;
          },
          false,
          'candidate-mutation-check'
        );
        scout.updateMutantWorkflow(mutant.id, {
          currentStage: 'verification',
          lastSuccessfulOperation: `intended mutant status: ${candidateMutation.status}`
        });

        scout.updateMutantStatus(mutant.id, 'Verifying', undefined, branch);
        const verifierResult = await omega.runTask(
          mutant.id,
          'verifier',
          `Run stripped-environment tests and verify Sonar analysis for commit ${candidateSha}.`,
          () => verifier.verifyAndCheckSonar(candidateSha),
          false,
          'verify-candidate'
        );
        scout.updateMutantWorkflow(mutant.id, {
          lastVerificationResult: {
            passed: verifierResult.passed,
            reason: verifierResult.reason,
            timestamp: new Date().toISOString()
          },
          currentStage: 'merge'
        });
        if (!verifierResult.passed) {
          throw new Error(verifierResult.reason || 'Verifier rejected the mutant branch.');
        }

        const commitSha = await omega.runTask(
          mutant.id,
          'integrator',
          `Fast-forward verified commit ${candidateSha} into main.`,
          () => mergeVerifiedBranch(targetRepo, branch, candidateSha, sha => {
            scout.recordMerge(mutant.id, branch, sha);
          }),
          false,
          'merge-verified-candidate'
        );
        branchReady = false;
        scout.markMutantComplete(mutant.id);
        console.log(`Merged ${branch} into main at ${commitSha}`);
      } catch (error) {
        const reason = String(error);
        console.error(`Mutant ${mutant.id} failed: ${reason}`);
        scout.updateMutantStatus(mutant.id, 'Failed', reason, branch);
        if (branchReady) cleanupRejectedBranch(targetRepo, branch);
        scout.markMutantComplete(mutant.id);
      }
    }

    if (startupBranch.startsWith('mutant/')) {
      await runIntruderScenarios();
    }

    if (git(targetRepo, ['branch', '--show-current']) !== 'main') checkoutMain(targetRepo);
    assertTargetTreeClean(targetRepo);
    await omega.runTask(
      'final-mutation-analysis',
      'scout',
      'Run final Stryker analysis on merged main and checkpoint actual scores.',
      () => scout.runFinalMutationCheck(),
      false,
      'final-mutation-analysis'
    );
    intruder.markReported();
    await omega.runTask(
      'morning-report',
      'integrator',
      'Generate the final human-readable and interactive reports.',
      () => new ReporterAgent().generateReports(),
      false,
      'generate-report'
    );

    console.log('NightGate orchestration completed successfully.');
    fs.appendFileSync(logPath, `[${new Date().toISOString()}] [ORCHESTRATOR] NightGate orchestration completed successfully.\n`);
  } finally {
    await omega.stop();
  }
}

if (require.main === module) {
  main().catch(err => {
    console.error('Fatal orchestration error:', err);
    process.exit(1);
  });
}
