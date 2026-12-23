import { execFileSync } from 'child_process';
import { ScoutAgent } from './agents/scout';
import { IntruderAgent } from './agents/intruder';
import { WriterAgent } from './agents/writer';
import { WardenGuard } from './guards/warden';
import { VerifierGuard } from './guards/verifier';
import { ReporterAgent } from './agents/reporter';
import * as fs from 'fs';
import * as path from 'path';

function git(targetRepo: string, args: string[], allowFailure: boolean = false): string {
  try {
    return execFileSync('git', ['-C', targetRepo, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', allowFailure ? 'ignore' : 'pipe'],
      windowsHide: true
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

function checkoutMain(targetRepo: string): void {
  git(targetRepo, ['rev-parse', '--verify', 'refs/heads/main']);
  git(targetRepo, ['checkout', 'main']);
}

function branchExists(targetRepo: string, branch: string): boolean {
  return git(targetRepo, ['show-ref', '--verify', `refs/heads/${branch}`], true) !== '';
}

function branchIsMerged(targetRepo: string, branch: string): boolean {
  try {
    execFileSync('git', ['-C', targetRepo, 'merge-base', '--is-ancestor', branch, 'main'], {
      stdio: 'ignore',
      windowsHide: true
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

function recoverInterruptedBranch(targetRepo: string): boolean {
  const currentBranch = git(targetRepo, ['branch', '--show-current']);
  if (/^mutant\/mut_[a-f0-9]{12}$/.test(currentBranch)) {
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
    const branchPaths = git(targetRepo, ['diff', '--name-only', '-z', `main...${branch}`, '--'])
      .split('\0')
      .filter(Boolean);
    for (const file of branchPaths) {
      if (!changedPaths.includes(file)) changedPaths.push(file);
    }
  }
  checkoutMain(targetRepo);
  if (changedPaths.length) {
    git(targetRepo, ['restore', '--source=main', '--staged', '--worktree', '--', ...changedPaths]);
  }
  const mutantId = branch.slice('mutant/'.length);
  const generatedTest = path.join(targetRepo, 'tests', `test_${mutantId.toLowerCase()}.test.ts`);
  if (
    fs.existsSync(generatedTest) &&
    fs.readFileSync(generatedTest, 'utf8').includes(`NIGHTGATE_MUTANT_ID: ${mutantId}`)
  ) {
    fs.unlinkSync(generatedTest);
  }
  if (branchExists(targetRepo, branch)) {
    git(targetRepo, ['branch', '-D', branch]);
  }
  assertTargetTreeClean(targetRepo);
}

export function finishBranch(
  targetRepo: string,
  branch: string,
  testFile: string,
  afterMerge?: (commitSha: string) => void
): string {
  git(targetRepo, ['add', '--', testFile]);
  const stagedPaths = git(targetRepo, ['diff', '--cached', '--name-only'])
    .split(/\r?\n/)
    .filter(Boolean);
  if (stagedPaths.includes(testFile)) {
    git(targetRepo, [
      '-c', 'user.name=NightGate',
      '-c', 'user.email=nightgate@localhost',
      'commit', '-m', `Add verified mutant test ${path.basename(testFile)}`
    ]);
  } else if (Number(git(targetRepo, ['rev-list', '--count', 'main..HEAD'])) === 0) {
    throw new Error(`Branch ${branch} has no test commit to merge.`);
  }
  checkoutMain(targetRepo);
  git(targetRepo, ['merge', '--ff-only', branch]);
  const commitSha = git(targetRepo, ['rev-parse', 'HEAD']);
  afterMerge?.(commitSha);
  git(targetRepo, ['branch', '-d', branch]);
  assertTargetTreeClean(targetRepo);
  return commitSha;
}

async function main(): Promise<void> {
  const logPath = path.resolve('runs/night-shift.log');
  const targetRepo = path.resolve(process.env.TARGET_REPO_PATH || '../target-repo');
  fs.mkdirSync('runs', { recursive: true });
  fs.appendFileSync(logPath, `[${new Date().toISOString()}] [ORCHESTRATOR] NightGate agent orchestration starting...\n`);

  console.log('Starting NightGate Agent Team Orchestration...');
  const scout = new ScoutAgent(targetRepo);
  if (recoverInterruptedBranch(targetRepo)) {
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

if (require.main === module) {
  main().catch(err => {
    console.error('Fatal orchestration error:', err);
    process.exit(1);
  });
}
