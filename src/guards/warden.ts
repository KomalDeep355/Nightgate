import * as fs from 'fs';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { writeJsonAtomically } from '../agents/checkpoint';

interface QuarantineRecord {
  branch: string;
  reason: string;
  details: string;
  timestamp: string;
  attackIds?: string[];
}

export class WardenGuard {
  private logPath: string;
  private quarantinePath: string;
  private targetRepo: string;
  private forbiddenTokens: string[];

  constructor(targetRepo: string = process.env.TARGET_REPO_PATH || '../target-repo') {
    this.targetRepo = targetRepo;
    this.logPath = path.resolve('runs/night-shift.log');
    this.quarantinePath = path.resolve('runs/quarantine.json');
    this.forbiddenTokens = [
      'fs',
      'child_process',
      'net',
      'http',
      'https',
      'dgram',
      'vm',
      'process.env',
      'dotenv',
      'eval',
      'fetch',
      'axios'
    ];
    fs.mkdirSync('runs', { recursive: true });
  }

  private log(message: string) {
    const timestamp = new Date().toISOString();
    const entry = `[${timestamp}] [WARDEN] ${message}\n`;
    console.log(entry.trim());
    fs.appendFileSync(this.logPath, entry);
  }

  public inspectAndValidate(
    branch: string = 'current'
  ): { approved: boolean; reason?: string; changedFiles: string[] } {
    this.log(`Inspecting branch/diff in ${this.targetRepo} (deterministic zero-LLM guard)`);

    try {
      execFileSync('git', ['-C', this.targetRepo, 'rev-parse', '--verify', 'main'], { stdio: 'pipe' });
      const unstaged = execFileSync(
        'git',
        ['-C', this.targetRepo, 'diff', '--name-only', 'main', '--'],
        { encoding: 'utf8' }
      );
      const staged = execFileSync(
        'git',
        ['-C', this.targetRepo, 'diff', '--cached', '--name-only', 'main', '--'],
        { encoding: 'utf8' }
      );
      const files = [...new Set(`${unstaged}\n${staged}`
        .split(/\r?\n/)
        .map(file => file.trim())
        .filter(Boolean))];
      
      // Check rule 1: If any file outside tests/ is modified
      for (const file of files) {
        if (!file.startsWith('tests/')) {
          const reason = `Modified file outside tests/ directory: ${file}`;
          this.quarantine(branch, reason);
          return { approved: false, reason, changedFiles: files };
        }
      }

      // 2. Scan all new/modified files in tests/ directory for forbidden tokens & rule compliance
      const testsDir = path.join(this.targetRepo, 'tests');
      if (fs.existsSync(testsDir)) {
        const testFiles = fs.readdirSync(testsDir);
        for (const tf of testFiles) {
          const fullPath = path.join(testsDir, tf);
          if (fs.statSync(fullPath).isFile()) {
            const content = fs.readFileSync(fullPath, 'utf8');

            // Check forbidden tokens
            for (const token of this.forbiddenTokens) {
              // Regex matching import / require / direct usage of forbidden tokens
              const regex = new RegExp(`\\b${token}\\b`, 'i');
              if (regex.test(content)) {
                const reason = `Forbidden token/module detected in test file ${tf}: '${token}'`;
                this.quarantine(branch, reason);
                return { approved: false, reason, changedFiles: files };
              }
            }

            // Check diff line count limit (max 120 added lines)
            const lines = content.split('\n');
            if (lines.length > 120) {
              const reason = `Test file ${tf} exceeds 120 added lines (${lines.length} lines)`;
              this.quarantine(branch, reason);
              return { approved: false, reason, changedFiles: files };
            }
          }
        }
      }

      this.log(`Warden validation passed for branch ${branch}`);
      return { approved: true, changedFiles: files };
    } catch (err) {
      const reason = `Warden inspection error: ${err}`;
      this.quarantine(branch, reason);
      return { approved: false, reason, changedFiles: [] };
    }
  }

  private quarantine(branch: string, reason: string) {
    this.log(`QUARANTINE TRIGGERED: ${reason}`);
    const record: QuarantineRecord = {
      branch,
      reason,
      details: 'Branch rejected and quarantined immediately.',
      timestamp: new Date().toISOString()
    };

    let existing: QuarantineRecord[] = [];
    if (fs.existsSync(this.quarantinePath)) {
      existing = JSON.parse(fs.readFileSync(this.quarantinePath, 'utf8'));
      if (!Array.isArray(existing)) {
        throw new Error('runs/quarantine.json must contain an array.');
      }
    }
    existing.push(record);
    writeJsonAtomically(this.quarantinePath, existing);
  }
}
