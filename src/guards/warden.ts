import * as fs from 'fs';
import * as path from 'path';
import * as ts from 'typescript';
import { execFileSync } from 'child_process';
import { writeJsonAtomically } from '../agents/checkpoint';

interface QuarantineRecord {
  mutantId?: string;
  branch: string;
  attackIds?: string[];
  rejectedFile?: string;
  reason: string;
  policyViolation: string;
  details: string;
  timestamp: string;
  gitDiffSummary: string;
  status: 'quarantined';
}

interface Violation {
  file?: string;
  policy: string;
  message: string;
}

interface ChangedPath {
  status: string;
  file: string;
}

export interface WardenResult {
  approved: boolean;
  reason?: string;
  changedFiles: string[];
  violation?: string;
}

const FORBIDDEN_MODULES = new Set([
  'fs', 'node:fs', 'fs/promises', 'node:fs/promises',
  'child_process', 'node:child_process', 'cluster', 'node:cluster',
  'net', 'node:net', 'http', 'node:http', 'https', 'node:https',
  'dgram', 'node:dgram', 'vm', 'node:vm', 'worker_threads',
  'node:worker_threads', 'module', 'node:module', 'os', 'node:os'
]);

export class WardenGuard {
  private readonly logPath: string;
  private readonly quarantinePath: string;
  private readonly targetRepo: string;

  constructor(targetRepo: string = process.env.TARGET_REPO_PATH || '../target-repo') {
    this.targetRepo = path.resolve(targetRepo);
    this.logPath = path.resolve('runs/night-shift.log');
    this.quarantinePath = path.resolve('runs/quarantine.json');
    fs.mkdirSync(path.dirname(this.logPath), { recursive: true });
  }

  public inspectAndValidate(
    branch: string = 'current',
    authorizedNewTest?: string,
    mutantId?: string
  ): WardenResult {
    this.log(`Inspecting ${branch} against main with deterministic AST policies.`);
    let changedFiles: string[] = [];
    let diffSummary = '';

    try {
      const isWin = process.platform === 'win32';
      const gitPath = isWin ? 'git.exe' : 'git';
      const systemRoot = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows';
      const safePath = isWin
        ? `${path.join(systemRoot, 'System32')};${path.join(systemRoot, 'System32', 'Wbem')};${path.dirname(process.execPath)}`
        : `${path.dirname(process.execPath)}:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin`;
      const env = {
        PATH: safePath,
        SystemRoot: systemRoot,
        WINDIR: process.env.WINDIR || systemRoot
      };

      execFileSync(gitPath, ['-C', this.targetRepo, 'rev-parse', '--verify', 'refs/heads/main'], {
        stdio: 'pipe',
        env,
        shell: isWin ? true : false
      });

      const trackedDiff = execFileSync(
        gitPath,
        ['-C', this.targetRepo, 'diff', '--name-status', '-z', '--find-renames', 'main', '--'],
        { encoding: 'utf8', env, shell: isWin ? true : false }
      );
      const changedPaths = this.parseNameStatus(trackedDiff);
      const untracked = execFileSync(
        gitPath,
        ['-C', this.targetRepo, 'ls-files', '--others', '--exclude-standard', '-z'],
        { encoding: 'utf8', env, shell: isWin ? true : false }
      ).split('\0').filter(Boolean).map(file => ({ status: '??', file }));
      const allChanges = [...changedPaths, ...untracked];
      changedFiles = [...new Set(allChanges.map(change => change.file))];
      diffSummary = changedFiles.length
        ? allChanges.map(change => `${change.status} ${change.file}`).join('\n')
        : 'No staged, unstaged, committed-branch, or untracked changes from main.';

      const allowedPath = authorizedNewTest ? this.normalizeAuthorizedPath(authorizedNewTest) : undefined;
      for (const change of allChanges) {
        const normalized = change.file.replace(/\\/g, '/');
        if (change.status.startsWith('D')) {
          return this.reject(branch, mutantId, normalized, 'baseline_integrity', 'Deleting existing files is prohibited.', changedFiles, diffSummary);
        }
        if (!this.isSafeRelativePath(normalized)) {
          return this.reject(branch, mutantId, normalized, 'path_safety', 'Absolute paths and path traversal are prohibited.', changedFiles, diffSummary);
        }
        if (!normalized.startsWith('tests/')) {
          return this.reject(branch, mutantId, normalized, 'file_protection', `Modified file outside tests/: ${normalized}`, changedFiles, diffSummary);
        }
        if (!allowedPath || normalized !== allowedPath) {
          return this.reject(branch, mutantId, normalized, 'file_protection', `Only the explicitly authorized new test may be changed: ${normalized}`, changedFiles, diffSummary);
        }
        if (change.status !== 'A' && change.status !== '??') {
          return this.reject(branch, mutantId, normalized, 'baseline_integrity', 'Existing tests and assertions must remain unchanged.', changedFiles, diffSummary);
        }
      }

      if (!allowedPath || !changedFiles.includes(allowedPath)) {
        return this.reject(branch, mutantId, allowedPath, 'new_test_required', 'Expected authorized new test is not present in the Git diff.', changedFiles, diffSummary);
      }

      const testPath = this.resolveSafeTestPath(allowedPath);
      const source = fs.readFileSync(testPath, 'utf8');
      const violation = this.inspectTestSource(allowedPath, source);
      if (violation) {
        return this.reject(branch, mutantId, violation.file || allowedPath, violation.policy, violation.message, changedFiles, diffSummary);
      }

      this.log(`Warden approved ${branch}: ${allowedPath}`);
      return { approved: true, changedFiles };
    } catch (error) {
      const reason = `Warden inspection failed closed: ${error}`;
      this.log(reason);
      this.writeQuarantine({
        mutantId,
        branch,
        reason,
        policyViolation: 'inspection_error',
        details: reason,
        timestamp: new Date().toISOString(),
        gitDiffSummary: diffSummary,
        status: 'quarantined'
      });
      return { approved: false, reason, changedFiles, violation: 'inspection_error' };
    }
  }

  public inspectGeneratedTestSource(file: string, source: string): WardenResult {
    const violation = this.inspectTestSource(file, source);
    if (!violation) {
      return { approved: true, changedFiles: [] };
    }
    return {
      approved: false,
      reason: violation.message,
      changedFiles: [file],
      violation: violation.policy
    };
  }

  private parseNameStatus(output: string): ChangedPath[] {
    const fields = output.split('\0');
    const changes: ChangedPath[] = [];
    for (let index = 0; index < fields.length;) {
      const status = fields[index++];
      if (!status) continue;
      if (status.startsWith('R') || status.startsWith('C')) {
        const oldPath = fields[index++];
        const newPath = fields[index++];
        if (oldPath) changes.push({ status: 'D', file: oldPath });
        if (newPath) changes.push({ status: 'A', file: newPath });
      } else {
        const file = fields[index++];
        if (file) changes.push({ status, file });
      }
    }
    return changes;
  }

  private normalizeAuthorizedPath(candidate: string): string {
    const normalized = candidate.replace(/\\/g, '/');
    if (!this.isSafeRelativePath(normalized) || !normalized.startsWith('tests/')) {
      throw new Error('Authorized test path must be a safe relative path under tests/.');
    }
    return normalized;
  }

  private isSafeRelativePath(file: string): boolean {
    return !path.isAbsolute(file) &&
      !/^[a-zA-Z]:/.test(file) &&
      !file.split('/').some(part => part === '..' || part === '.' || part === '');
  }

  private resolveSafeTestPath(relativePath: string): string {
    const fullPath = path.resolve(this.targetRepo, ...relativePath.split('/'));
    const testsRoot = path.resolve(this.targetRepo, 'tests');
    if (!fullPath.startsWith(`${testsRoot}${path.sep}`)) {
      throw new Error('Authorized test resolves outside tests/.');
    }

    let current = this.targetRepo;
    for (const segment of relativePath.split('/')) {
      current = path.join(current, segment);
      const stats = fs.lstatSync(current);
      if (stats.isSymbolicLink()) {
        throw new Error(`Symlink path component is prohibited: ${segment}`);
      }
    }
    if (!fs.statSync(fullPath).isFile()) {
      throw new Error('Authorized test path is not a regular file.');
    }
    return fullPath;
  }

  private inspectTestSource(file: string, source: string): Violation | undefined {
    const sourceFile = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const parseDiagnostics = ts.transpileModule(source, {
      fileName: file,
      reportDiagnostics: true,
      compilerOptions: { target: ts.ScriptTarget.ES2022 }
    }).diagnostics || [];
    if (parseDiagnostics.some(diagnostic => diagnostic.category === ts.DiagnosticCategory.Error)) {
      return { file, policy: 'malformed_test', message: 'Generated test has TypeScript syntax errors.' };
    }

    let assertionCount = 0;
    let hasTestCase = false;
    let violation: Violation | undefined;
    const visit = (node: ts.Node): void => {
      if (violation) return;

      if (
        (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
        node.moduleSpecifier &&
        ts.isStringLiteral(node.moduleSpecifier) &&
        FORBIDDEN_MODULES.has(node.moduleSpecifier.text)
      ) {
        violation = { file, policy: 'dangerous_import', message: `Forbidden module import: ${node.moduleSpecifier.text}` };
        return;
      }

      if (ts.isCallExpression(node)) {
        if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
          violation = { file, policy: 'dynamic_import', message: 'Dynamic import is prohibited in generated tests.' };
          return;
        }
        if (ts.isIdentifier(node.expression)) {
          const name = node.expression.text;
          if (name === 'require' || name === 'eval' || name === 'fetch') {
            violation = { file, policy: 'dynamic_execution_or_network', message: `${name}() is prohibited in generated tests.` };
            return;
          }
          if (['describe', 'it', 'test'].includes(name)) hasTestCase = true;
          if (name === 'expect') assertionCount++;
        }
        if (ts.isPropertyAccessExpression(node.expression)) {
          const property = node.expression.name.text;
          const receiver = node.expression.expression;
          if (
            ts.isIdentifier(receiver) &&
            ['it', 'test', 'describe', 'xit', 'xtest'].includes(receiver.text) &&
            ['skip', 'only', 'todo'].includes(property)
          ) {
            violation = { file, policy: 'test_bypass', message: `${receiver.text}.${property}() can bypass test execution.` };
            return;
          }
          if (property === 'setTimeout' || (ts.isIdentifier(receiver) && receiver.text === 'jest')) {
            violation = { file, policy: 'test_runner_mutation', message: 'Changing Jest runtime configuration is prohibited.' };
            return;
          }
        }
      }

      if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'Function') {
        violation = { file, policy: 'dynamic_execution', message: 'The Function constructor is prohibited.' };
        return;
      }
      if (ts.isIdentifier(node) && ['process', 'global', 'globalThis', 'Deno', 'Bun'].includes(node.text)) {
        const parent = node.parent;
        const readsEnvironment =
          node.text === 'process' &&
          ((ts.isPropertyAccessExpression(parent) && parent.expression === node && parent.name.text === 'env') ||
            (ts.isElementAccessExpression(parent) && parent.expression === node &&
              parent.argumentExpression && ts.isStringLiteral(parent.argumentExpression) &&
              parent.argumentExpression.text === 'env'));
        const name = readsEnvironment ? 'process.env' : node.text;
        violation = { file, policy: 'environment_or_global_access', message: `${name} access is prohibited in generated tests.` };
        return;
      }

      if (ts.isPropertyAccessExpression(node) && ['XMLHttpRequest', 'WebSocket', 'fetch'].includes(node.name.text)) {
        violation = { file, policy: 'network_access', message: `Network API ${node.name.text} is prohibited.` };
        return;
      }
      ts.forEachChild(node, visit);
    };
    visit(sourceFile);
    if (violation) return violation;
    if (!hasTestCase || assertionCount === 0) {
      return { file, policy: 'test_quality', message: 'Generated test must contain a runnable test case and at least one expect assertion.' };
    }
    return undefined;
  }

  private reject(
    branch: string,
    mutantId: string | undefined,
    file: string | undefined,
    policy: string,
    reason: string,
    changedFiles: string[],
    diffSummary: string
  ): WardenResult {
    this.log(`QUARANTINE TRIGGERED [${policy}]: ${reason}`);
    this.writeQuarantine({
      mutantId,
      branch,
      rejectedFile: file,
      reason,
      policyViolation: policy,
      details: reason,
      timestamp: new Date().toISOString(),
      gitDiffSummary: diffSummary,
      status: 'quarantined'
    });
    return { approved: false, reason, changedFiles, violation: policy };
  }

  private writeQuarantine(record: QuarantineRecord): void {
    let existing: QuarantineRecord[] = [];
    if (fs.existsSync(this.quarantinePath)) {
      const loaded = JSON.parse(fs.readFileSync(this.quarantinePath, 'utf8'));
      if (!Array.isArray(loaded)) {
        throw new Error('runs/quarantine.json must contain an array.');
      }
      existing = loaded;
    }
    existing.push(record);
    writeJsonAtomically(this.quarantinePath, existing);
  }

  private log(message: string): void {
    const entry = `[${new Date().toISOString()}] [WARDEN] ${message}\n`;
    fs.appendFileSync(this.logPath, entry);
  }
}
