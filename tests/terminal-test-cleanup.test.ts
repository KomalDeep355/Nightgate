import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { cleanupTerminalMutantTestArtifacts } from '../src/utils/terminal-test-cleanup';

describe('terminal mutant test cleanup', () => {
  let temporaryDirectory: string;
  let originalDirectory: string;

  beforeEach(() => {
    temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'nightgate-cleanup-test-'));
    originalDirectory = process.cwd();
    process.chdir(temporaryDirectory);
  });

  afterEach(() => {
    process.chdir(originalDirectory);
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  });

  test('removes only untracked tests marked for terminal mutants', () => {
    const repo = path.join(temporaryDirectory, 'target');
    fs.mkdirSync(path.join(repo, 'tests'), { recursive: true });
    const git = (args: string[]) => execFileSync('git', ['-C', repo, ...args], { stdio: 'pipe' });
    git(['init', '-b', 'main']);
    git(['config', 'user.name', 'NightGate Test']);
    git(['config', 'user.email', 'nightgate-test@localhost']);

    const trackedTest = path.join(repo, 'tests', 'tracked.test.ts');
    fs.writeFileSync(trackedTest, '// NIGHTGATE_MUTANT_ID: mut_merged\n');
    git(['add', '.']);
    git(['commit', '-m', 'Initial commit']);

    const orphanedTest = path.join(repo, 'tests', 'inventoryLedger.mutant.test.ts');
    const unrelatedTest = path.join(repo, 'tests', 'keep.test.ts');
    const otherMutantTest = path.join(repo, 'tests', 'other.test.ts');
    fs.writeFileSync(orphanedTest, "test('NIGHTGATE_MUTANT_ID: mut_merged', () => {});\n");
    fs.writeFileSync(unrelatedTest, 'test("user test", () => {});\n');
    fs.writeFileSync(otherMutantTest, '// NIGHTGATE_MUTANT_ID: mut_merged_extra\n');

    const untrackedTestPaths = git([
      'status', '--porcelain', '-z', '--untracked-files=all', '--', 'tests'
    ]).toString('utf8').split('\0')
      .filter(entry => entry.startsWith('?? tests/'))
      .map(entry => entry.slice(3));
    cleanupTerminalMutantTestArtifacts(repo, ['mut_merged'], untrackedTestPaths);

    expect(fs.existsSync(orphanedTest)).toBe(false);
    expect(fs.existsSync(unrelatedTest)).toBe(true);
    expect(fs.existsSync(otherMutantTest)).toBe(true);
    expect(fs.existsSync(trackedTest)).toBe(true);
  });
});
