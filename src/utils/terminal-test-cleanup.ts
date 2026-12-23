import * as fs from 'fs';
import * as path from 'path';

export function cleanupTerminalMutantTestArtifacts(
  targetRepo: string,
  terminalMutantIds: string[],
  untrackedTestPaths: string[]
): void {
  const terminalIds = new Set(terminalMutantIds);
  for (const mutantId of terminalIds) {
    if (!/^[a-zA-Z0-9_-]+$/.test(mutantId)) {
      throw new Error(`Terminal mutant identifier is unsafe: ${mutantId}`);
    }
  }

  const testsRoot = path.resolve(targetRepo, 'tests');
  if (!fs.existsSync(testsRoot)) return;
  const testsRootStats = fs.lstatSync(testsRoot);
  if (!testsRootStats.isDirectory() || testsRootStats.isSymbolicLink()) return;

  const targetRoot = path.resolve(targetRepo);
  for (const testPath of untrackedTestPaths) {
    if (!/^tests\/[^/]+\.test\.ts$/.test(testPath)) continue;

    const absolutePath = path.resolve(targetRepo, ...testPath.split('/'));
    if (!absolutePath.startsWith(`${targetRoot}${path.sep}`)) {
      throw new Error(`Untracked test path resolves outside target repo: ${testPath}`);
    }
    const stats = fs.lstatSync(absolutePath);
    if (!stats.isFile() || stats.isSymbolicLink()) continue;

    const contents = fs.readFileSync(absolutePath, 'utf8');
    const mutantId = [...terminalIds].find(id =>
      new RegExp(`NIGHTGATE_MUTANT_ID: ${id}(?![a-zA-Z0-9_-])`).test(contents)
    );
    if (!mutantId) continue;

    fs.unlinkSync(absolutePath);
    console.log(`Removed stale generated test for terminal mutant ${mutantId}: ${testPath}`);
  }
}
