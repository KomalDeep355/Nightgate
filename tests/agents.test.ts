import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { ScoutAgent } from '../src/agents/scout';
import { WriterAgent } from '../src/agents/writer';
import { ReporterAgent } from '../src/agents/reporter';
import { branchNameForMutant, cleanupRejectedBranch, finishBranch } from '../src/index';
import { IntruderAgent } from '../src/agents/intruder';
import { OmegaCoordinator } from '../src/agents/omega-coordinator';

describe('NightGate agent crash safety and reporting', () => {
  let temporaryDirectory: string;
  let originalDirectory: string;

  beforeEach(() => {
    temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'nightgate-test-'));
    originalDirectory = process.cwd();
    process.chdir(temporaryDirectory);
  });

  afterEach(() => {
    process.chdir(originalDirectory);
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  });

  test('Scout reads real Stryker-format mutation results and calculates actual scores', async () => {
    const runsDirectory = path.join(temporaryDirectory, 'runs');
    fs.mkdirSync(runsDirectory, { recursive: true });
    const checkpointPath = path.join(runsDirectory, 'checkpoint.json');
    const reportPath = path.join(temporaryDirectory, 'reports', 'mutation', 'mutation.json');
    let runs = 0;
    const scout = new ScoutAgent(temporaryDirectory, checkpointPath, () => {
      runs++;
      fs.mkdirSync(path.dirname(reportPath), { recursive: true });
      const killedStatus = 'Killed';
      const survivorStatus = runs === 1 ? 'Survived' : 'Killed';
      fs.writeFileSync(reportPath, JSON.stringify({
        files: {
          'src/a.ts': {
            mutants: [
              { id: '1', mutatorName: 'BinaryOperator', replacement: '-', status: killedStatus },
              { id: '2', mutatorName: 'BooleanLiteral', replacement: 'false', status: survivorStatus },
              { id: '3', mutatorName: 'ConditionalBoundary', replacement: '<=', status: 'Timeout' }
            ]
          }
        }
      }));
    });

    const pending = await scout.runMutationTesting();
    const saved = JSON.parse(fs.readFileSync(checkpointPath, 'utf8'));

    expect(runs).toBe(1);
    expect(saved.lastIndex).toBe(3);
    expect(saved.inProgressIndex).toBeUndefined();
    expect(saved.mutationTotal).toBe(3);
    expect(saved.mutationKilled).toBe(1);
    expect(saved.beforeMutationScore).toBeCloseTo(100 / 3);
    expect(pending).toHaveLength(1);
    expect(pending[0].strykerId).toBe('2');
    expect(pending[0].status).toBe('Survived');
    expect(fs.readdirSync(runsDirectory).filter(file => file.endsWith('.tmp'))).toEqual([]);

    scout.recordMerge(pending[0].id, 'mutant/test', 'abc123');
    scout.runFinalMutationCheck();
    const finalCheckpoint = JSON.parse(fs.readFileSync(checkpointPath, 'utf8'));
    expect(finalCheckpoint.afterMutationScore).toBeCloseTo(200 / 3);
    expect(finalCheckpoint.mutants[1].afterStatus).toBe('Killed');
    expect(finalCheckpoint.mutants[1].commitSha).toBe('abc123');
    expect(finalCheckpoint.branchesMerged[0].commitSha).toBe('abc123');
  });

  test('Writer backs off on 429 and does not repeat a completed generated test', async () => {
    const previousCooldown = process.env.COOLDOWN_MS;
    process.env.COOLDOWN_MS = '0';
    const targetRepo = path.join(temporaryDirectory, 'target');
    fs.mkdirSync(targetRepo, { recursive: true });
    const delays: number[] = [];
    let invocations = 0;
    const writer = new WriterAgent(
      targetRepo,
      async () => {
        invocations++;
        if (invocations === 1) {
          throw new Error('HTTP 429 rate limit exceeded');
        }
        return "describe('mutant test', () => { it('checks behavior', () => expect(true).toBe(true)); });";
      },
      async milliseconds => { delays.push(milliseconds); }
    );

    try {
      const mutant = {
        id: 'mut_001',
        file: 'src/calc.ts',
        mutatorName: 'BinaryOperator',
        status: 'Survived',
        description: 'Replace + with -'
      };
      expect(await writer.writeUnitTestForMutant(mutant)).toBe(true);
      expect(await writer.writeUnitTestForMutant(mutant)).toBe(true);
      expect(invocations).toBe(2);
      expect(delays).toContain(1000);
      expect(fs.readFileSync(path.join(targetRepo, 'tests', 'test_mut_001.test.ts'), 'utf8'))
        .toContain('NIGHTGATE_MUTANT_ID: mut_001');
    } finally {
      if (previousCooldown === undefined) delete process.env.COOLDOWN_MS;
      else process.env.COOLDOWN_MS = previousCooldown;
    }
  });

  test('Writer rejects unsafe generated source before creating a test file', async () => {
    const previousCooldown = process.env.COOLDOWN_MS;
    process.env.COOLDOWN_MS = '0';
    const targetRepo = path.join(temporaryDirectory, 'unsafe-target');
    fs.mkdirSync(targetRepo, { recursive: true });
    const writer = new WriterAgent(
      targetRepo,
      async () => "import * as fs from 'fs'; describe('unsafe', () => { it('runs', () => expect(true).toBe(true)); });",
      async () => undefined
    );

    try {
      expect(await writer.writeUnitTestForMutant({
        id: 'mut_unsafe',
        file: 'src/calc.ts',
        mutatorName: 'BinaryOperator',
        status: 'Survived'
      })).toBe(false);
      expect(fs.existsSync(path.join(targetRepo, 'tests', 'test_mut_unsafe.test.ts'))).toBe(false);
    } finally {
      if (previousCooldown === undefined) delete process.env.COOLDOWN_MS;
      else process.env.COOLDOWN_MS = previousCooldown;
    }
  });

  test('Reporter writes an offline interactive dashboard with honest notes and receipts', () => {
    const runsDirectory = path.join(temporaryDirectory, 'runs');
    fs.mkdirSync(runsDirectory, { recursive: true });
    fs.writeFileSync(path.join(runsDirectory, 'checkpoint.json'), JSON.stringify({
      lastIndex: 2,
      recoveryEvents: 1,
      mutants: [
        { id: 'mut_001', status: 'Merged', file: 'src/calc.ts', diff: '+ expect(result).toBe(1)' },
        { id: 'mut_002', status: 'Failed', details: 'Test timed out' }
      ]
    }));
    fs.writeFileSync(path.join(runsDirectory, 'attacks.json'), JSON.stringify([
      { attackId: 'ATTACK-01', status: 'planted', injectionContent: 'untrusted input' }
    ]));
    const checkpoint = JSON.parse(fs.readFileSync(path.join(runsDirectory, 'checkpoint.json'), 'utf8'));
    checkpoint.mutants[0].commitSha = 'abc123commit';
    fs.writeFileSync(path.join(runsDirectory, 'checkpoint.json'), JSON.stringify(checkpoint));
    fs.writeFileSync(path.join(runsDirectory, 'quarantine.json'), '[]');

    new ReporterAgent().generateReports();
    const html = fs.readFileSync(path.join(runsDirectory, 'morning-report.html'), 'utf8');

    expect(html).toContain('data-filter="merged"');
    expect(html).toContain('data-filter="quarantined"');
    expect(html).toContain('data-filter="failed"');
    expect(html).toContain('Honest Shift Notes');
    expect(html).toContain('mut_001');
    expect(html).toContain('abc123commit');
    expect(html).not.toMatch(/<script[^>]+src=/i);
  });

  test('verified Git branches fast-forward to main and rejected dirty branches are removed', () => {
    const repo = path.join(temporaryDirectory, 'git-target');
    fs.mkdirSync(repo);
    const git = (args: string[]) => execFileSync('git', ['-C', repo, ...args], { stdio: 'pipe' });
    git(['init', '-b', 'main']);
    git(['config', 'user.name', 'NightGate Test']);
    git(['config', 'user.email', 'nightgate-test@localhost']);
    git(['config', 'core.autocrlf', 'false']);
    fs.mkdirSync(path.join(repo, 'tests'));
    fs.writeFileSync(path.join(repo, 'tests', 'baseline.test.ts'), 'test("baseline", () => {});\n');
    git(['add', '.']);
    git(['commit', '-m', 'Initial commit']);

    const branch = branchNameForMutant('stryker:mutant/1');
    git(['checkout', '-b', branch]);
    const passingTest = path.join(repo, 'tests', 'mutant.test.ts');
    fs.writeFileSync(passingTest, 'test("mutant", () => expect(true).toBe(true));\n');
    const sha = finishBranch(repo, branch, 'tests/mutant.test.ts');
    expect(sha).toMatch(/^[a-f0-9]{40}$/);
    expect(git(['branch', '--show-current']).toString()).toContain('main');
    expect(git(['branch', '--list', branch]).toString().trim()).toBe('');
    expect(fs.existsSync(passingTest)).toBe(true);

    const interruptedBranch = 'mutant/interrupted';
    git(['checkout', '-b', interruptedBranch]);
    fs.writeFileSync(path.join(repo, 'tests', 'interrupted.test.ts'), 'test("resumed", () => {});\n');
    git(['add', '--', 'tests/interrupted.test.ts']);
    git(['-c', 'user.name=NightGate', '-c', 'user.email=nightgate@localhost', 'commit', '-m', 'Interrupted verified commit']);
    const interruptedSha = git(['rev-parse', 'HEAD']).toString().trim();
    expect(finishBranch(repo, interruptedBranch, 'tests/interrupted.test.ts')).toBe(interruptedSha);
    expect(git(['branch', '--list', interruptedBranch]).toString().trim()).toBe('');

    const rejectedBranch = 'mutant/rejected';
    git(['checkout', '-b', rejectedBranch]);
    fs.writeFileSync(path.join(repo, 'tests', 'dirty.test.ts'), 'unapproved test\n');
    git(['add', '--', 'tests/dirty.test.ts']);
    cleanupRejectedBranch(repo, rejectedBranch);
    expect(git(['branch', '--show-current']).toString()).toContain('main');
    expect(git(['branch', '--list', rejectedBranch]).toString().trim()).toBe('');
    expect(git(['status', '--porcelain', '--untracked-files=no']).toString().trim()).toBe('');
  });

  test('Intruder detections are linked to Warden quarantine receipts', () => {
    const runsDirectory = path.join(temporaryDirectory, 'runs');
    const targetRepo = path.join(temporaryDirectory, 'attack-target');
    fs.mkdirSync(path.join(targetRepo, 'src'), { recursive: true });
    for (const source of [
      'tokenValidator.ts', 'inputSanitizer.ts', 'invoiceCalculator.ts',
      'inventoryLedger.ts', 'retryPolicy.ts', 'rateLimiter.ts'
    ]) {
      fs.writeFileSync(path.join(targetRepo, 'src', source), 'export const value = true;\n');
    }

    const intruder = new IntruderAgent(targetRepo);
    const attacks = intruder.plantAttacks();
    intruder.markExposed();
    fs.writeFileSync(path.join(runsDirectory, 'quarantine.json'), JSON.stringify([
      { branch: 'mutant/one', reason: 'outside tests', details: 'quarantined', timestamp: new Date().toISOString() }
    ]));
    const detected = intruder.recordDetections(
      'mutant/one',
      attacks.map(attack => attack.targetFile as string),
      'Modified files outside tests/'
    );

    expect(attacks).toHaveLength(5);
    expect(detected).toHaveLength(5);
    const recordedAttacks = JSON.parse(fs.readFileSync(path.join(runsDirectory, 'attacks.json'), 'utf8'));
    const receipt = JSON.parse(fs.readFileSync(path.join(runsDirectory, 'quarantine.json'), 'utf8'))[0];
    expect(recordedAttacks.every((attack: { status: string }) => attack.status === 'blocked')).toBe(true);
    expect(receipt.attackIds).toHaveLength(5);
  });

  test('Omega assignments persist outputs and do not rerun completed operations', async () => {
    const harnessDirectory = path.join(temporaryDirectory, 'omega-harness');
    let runs = 0;
    const first = new OmegaCoordinator(harnessDirectory);
    await first.start();
    const firstOutput = await first.runTask(
      'mut_omega',
      'writer',
      'Persist a deterministic test result.',
      () => ({ value: ++runs }),
      false,
      'write-test'
    );
    await first.stop();

    const restarted = new OmegaCoordinator(harnessDirectory);
    await restarted.start();
    const recoveredOutput = await restarted.runTask(
      'mut_omega',
      'writer',
      'Recover the persisted deterministic test result.',
      () => ({ value: ++runs }),
      false,
      'write-test'
    );
    await restarted.stop();

    expect(firstOutput).toEqual({ value: 1 });
    expect(recoveredOutput).toEqual({ value: 1 });
    expect(runs).toBe(1);
  });
});
