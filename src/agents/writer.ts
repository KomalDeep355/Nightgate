import * as fs from 'fs';
import * as path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { writeJsonAtomically } from './checkpoint';

const execFileAsync = promisify(execFile);
const DEFAULT_COOLDOWN_MS = 25000;
const MAX_BACKOFF_MS = 300000;

interface Mutant {
  id: string;
  file: string;
  mutatorName: string;
  status: string;
  description?: string;
}

type PromptRunner = (prompt: string, cwd: string) => Promise<string>;
type Sleeper = (milliseconds: number) => Promise<void>;

const runTirion: PromptRunner = async (prompt, cwd) => {
  const result = await execFileAsync(process.env.TIRION_BIN || 'tirion', ['--prompt', prompt], {
    cwd,
    maxBuffer: 10 * 1024 * 1024,
    windowsHide: true
  });
  return result.stdout;
};

const sleep: Sleeper = milliseconds =>
  new Promise(resolve => setTimeout(resolve, milliseconds));

export class WriterAgent {
  private logPath: string;
  private targetRepo: string;
  private lastInvocationPath: string;
  private runPrompt: PromptRunner;
  private sleeper: Sleeper;

  constructor(
    targetRepo: string = process.env.TARGET_REPO_PATH || '../target-repo',
    runPrompt: PromptRunner = runTirion,
    sleeper: Sleeper = sleep
  ) {
    this.targetRepo = targetRepo;
    this.logPath = path.resolve('runs/night-shift.log');
    this.lastInvocationPath = path.resolve('runs/tirion-last-invocation.json');
    this.runPrompt = runPrompt;
    this.sleeper = sleeper;
    fs.mkdirSync('runs', { recursive: true });
  }

  private log(message: string) {
    const timestamp = new Date().toISOString();
    const entry = `[${timestamp}] [WRITER] ${message}\n`;
    console.log(entry.trim());
    fs.appendFileSync(this.logPath, entry);
  }

  public async writeUnitTestForMutant(mutant: Mutant): Promise<boolean> {
    this.log(`Preparing a unit test for mutant ${mutant.id} in ${this.targetRepo}`);
    
    try {
      fs.mkdirSync(path.join(this.targetRepo, 'tests'), { recursive: true });

      // Git branch setup in target repo
      const testFileName = `test_${mutant.id.toLowerCase()}.test.ts`;
      const testFilePath = path.join(this.targetRepo, 'tests', testFileName);
      const marker = `NIGHTGATE_MUTANT_ID: ${mutant.id}`;

      if (fs.existsSync(testFilePath)) {
        if (fs.readFileSync(testFilePath, 'utf8').includes(marker)) {
          this.log(`Found completed generated test for ${mutant.id}; skipping repeated Tirion work`);
          return true;
        }
        throw new Error(`Refusing to overwrite pre-existing test file ${testFilePath}`);
      }

      const prompt = [
        `Write a focused TypeScript Jest unit test that kills mutant ${mutant.id}.`,
        `Mutated file: ${mutant.file}. Mutator: ${mutant.mutatorName}.`,
        `Mutation description: ${mutant.description || 'not provided'}.`,
        'Return only complete test source code. Do not modify production files.',
        `Include the exact comment "${marker}" in the test.`
      ].join('\n');

      let testContent: string;
      let retry = 0;
      while (true) {
        await this.waitForCooldown();
        this.log(`Invoking tirion --prompt for ${mutant.id}`);
        try {
          testContent = await this.runPrompt(prompt, this.targetRepo);
          break;
        } catch (error) {
          if (!this.isRateLimitError(error)) {
            throw error;
          }
          const delay = Math.min(
            Math.max(this.getCooldownMs(), 1000) * (2 ** retry),
            MAX_BACKOFF_MS
          );
          retry++;
          this.log(`Tirion rate limit for ${mutant.id}; retrying after ${delay}ms`);
          await this.sleeper(delay);
        }
      }

      if (!testContent.trim()) {
        throw new Error(`Tirion returned an empty test for mutant ${mutant.id}`);
      }

      const markedContent = testContent.includes(marker)
        ? testContent
        : `// ${marker}\n${testContent}`;
      const temporaryPath = `${testFilePath}.${process.pid}.tmp`;
      fs.writeFileSync(temporaryPath, markedContent, { flag: 'w' });
      fs.renameSync(temporaryPath, testFilePath);
      this.log(`Successfully wrote unit test to ${testFilePath}`);
      return true;
    } catch (err) {
      this.log(`Error in WriterAgent for ${mutant.id}: ${err}`);
      return false;
    }
  }

  private async waitForCooldown(): Promise<void> {
    const cooldown = this.getCooldownMs();
    let lastInvocation = 0;
    if (fs.existsSync(this.lastInvocationPath)) {
      try {
        const saved = JSON.parse(fs.readFileSync(this.lastInvocationPath, 'utf8'));
        if (Number.isFinite(saved.timestamp)) {
          lastInvocation = saved.timestamp;
        }
      } catch (error) {
        this.log(`Could not read Tirion cooldown state; applying a full cooldown: ${error}`);
        lastInvocation = Date.now();
      }
    }

    const remaining = lastInvocation + cooldown - Date.now();
    if (remaining > 0) {
      await this.sleeper(remaining);
    }
    writeJsonAtomically(this.lastInvocationPath, { timestamp: Date.now() });
  }

  private getCooldownMs(): number {
    const configured = process.env.COOLDOWN_MS;
    if (configured === undefined) {
      return DEFAULT_COOLDOWN_MS;
    }
    const parsed = Number(configured);
    if (Number.isSafeInteger(parsed) && parsed >= 0) {
      return parsed;
    }
    this.log(`Invalid COOLDOWN_MS=${configured}; using ${DEFAULT_COOLDOWN_MS}ms`);
    return DEFAULT_COOLDOWN_MS;
  }

  private isRateLimitError(error: unknown): boolean {
    const detail = error as { code?: unknown; status?: unknown; message?: unknown; stderr?: unknown };
    const text = [detail.message, detail.stderr, detail.code, detail.status].join(' ');
    return detail.status === 429 || detail.code === 429 || /429|rate.?limit|too many requests/i.test(text);
  }
}
