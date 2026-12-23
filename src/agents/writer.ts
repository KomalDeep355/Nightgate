import * as fs from 'fs';
import * as path from 'path';
import * as ts from 'typescript';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { writeJsonAtomically } from './checkpoint';
import { WardenGuard } from '../guards/warden';
import { DEFAULT_TARGET_REPO_PATH, getSafeEnv } from '../utils/safeEnv';

const execFileAsync = promisify(execFile);
const DEFAULT_COOLDOWN_MS = 25000;
const MAX_BACKOFF_MS = 300000;
const MAX_RATE_LIMIT_RETRIES = 5;

interface Mutant {
  id: string;
  file: string;
  mutatorName: string;
  status: string;
  description?: string;
  replacement?: string;
  location?: unknown;
}

type PromptRunner = (prompt: string, cwd: string) => Promise<string>;
type Sleeper = (milliseconds: number) => Promise<void>;

const runTirion: PromptRunner = async (prompt, cwd) => {
  const result = await execFileAsync(
    process.env.TIRION_BIN || 'tirion',
    [
      '--prompt',
      prompt
    ],
    {
      cwd,
      env: getSafeEnv(),
      maxBuffer: 10 * 1024 * 1024,
      windowsHide: true
    }
  );
  return result.stdout;
};

const sleep: Sleeper = milliseconds =>
  new Promise(resolve => setTimeout(resolve, milliseconds));

export class WriterAgent {
  private logPath: string;
  private targetRepo: string;
  private lastInvocationPath: string;
  private invocationRecordsPath: string;
  private runPrompt: PromptRunner;
  private sleeper: Sleeper;

  constructor(
    targetRepo: string = process.env.TARGET_REPO_PATH || DEFAULT_TARGET_REPO_PATH,
    runPrompt: PromptRunner = runTirion,
    sleeper: Sleeper = sleep
  ) {
    this.targetRepo = targetRepo;
    this.logPath = path.resolve('runs/night-shift.log');
    this.lastInvocationPath = path.resolve('runs/tirion-last-invocation.json');
    this.invocationRecordsPath = path.resolve('runs/tirion-invocations.json');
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
        `Mutation replacement: ${mutant.replacement || 'not provided'}.`,
        `Mutation location: ${JSON.stringify(mutant.location || 'not provided')}.`,
        'Return only complete test source code. Do not modify production files or any files directly.',
        `Include the exact comment "${marker}" in the test.`
      ].join('\n');

      let testContent: string;
      let retry = 0;
      const invocationStarted = Date.now();
      while (true) {
        await this.waitForCooldown();
        this.log(`Invoking tirion --prompt for ${mutant.id}`);
        try {
          testContent = await this.runPrompt(prompt, this.targetRepo);
          const outputId = mutant.id.replace(/[^a-zA-Z0-9_-]/g, '_');
          fs.writeFileSync(
            path.resolve('runs', `tirion-output-${outputId}.txt`),
            testContent,
            'utf8'
          );
          const validated = this.validateTestSource(testContent, marker);
          testContent = validated;
          break;
        } catch (error) {
          if (!this.isRateLimitError(error)) {
            this.recordInvocation({
              mutantId: mutant.id,
              startedAt: new Date(invocationStarted).toISOString(),
              durationMs: Date.now() - invocationStarted,
              retries: retry,
              outcome: 'failed',
              reason: String(error)
            });
            throw error;
          }
          if (retry >= MAX_RATE_LIMIT_RETRIES) {
            this.recordInvocation({
              mutantId: mutant.id,
              startedAt: new Date(invocationStarted).toISOString(),
              durationMs: Date.now() - invocationStarted,
              retries: retry,
              outcome: 'rate-limited',
              reason: 'Retry limit reached.'
            });
            throw new Error(`Tirion rate-limit retry limit (${MAX_RATE_LIMIT_RETRIES}) reached.`);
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

      const temporaryPath = `${testFilePath}.${process.pid}.tmp`;
      fs.writeFileSync(temporaryPath, testContent, { flag: 'wx' });
      fs.renameSync(temporaryPath, testFilePath);
      this.recordInvocation({
        mutantId: mutant.id,
        startedAt: new Date(invocationStarted).toISOString(),
        durationMs: Date.now() - invocationStarted,
        retries: retry,
        outcome: 'written'
      });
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

  private validateTestSource(source: string, marker: string): string {
    if (!source.trim()) {
      throw new Error('Tirion returned an empty test.');
    }
    const fencedBlock = source.match(/```[^\r\n`]*\r?\n([\s\S]*?)```/);
    const cleanSource = (fencedBlock ? fencedBlock[1] : source).trim();

    const markedSource = cleanSource.includes(marker) ? cleanSource : `// ${marker}\n${cleanSource}`;
    const parsed = ts.createSourceFile(
      'generated.test.ts',
      markedSource,
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TS
    );
    const diagnostics = ts.transpileModule(markedSource, {
      fileName: 'generated.test.ts',
      reportDiagnostics: true,
      compilerOptions: { target: ts.ScriptTarget.ES2022 }
    }).diagnostics || [];
    const errors = diagnostics.filter(
      diagnostic => diagnostic.category === ts.DiagnosticCategory.Error
    );

    if (errors.length > 0) {
      const details = errors.map(diagnostic => {
        const message = ts.flattenDiagnosticMessageText(
          diagnostic.messageText,
          '\n'
        );

        if (diagnostic.file && diagnostic.start !== undefined) {
          const position = diagnostic.file.getLineAndCharacterOfPosition(
            diagnostic.start
          );

          return `Line ${position.line + 1}, Column ${position.character + 1}: ${message}`;
        }

        return message;
      });

      throw new Error(
        `Tirion output contains TypeScript syntax errors:\n${details.join('\n')}`
      );
    }

    let hasTest = false;
    let hasAssertion = false;
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
        if (['describe', 'test', 'it'].includes(node.expression.text)) hasTest = true;
        if (node.expression.text === 'expect') hasAssertion = true;
      }
      ts.forEachChild(node, visit);
    };
    visit(parsed);
    if (!hasTest || !hasAssertion) {
      throw new Error('Tirion output must include an executable test case and an expect assertion.');
    }
    const safety = new WardenGuard(this.targetRepo)
      .inspectGeneratedTestSource('tests/generated.test.ts', markedSource);
    if (!safety.approved) {
      throw new Error(`Tirion output rejected before writing [${safety.violation}]: ${safety.reason}`);
    }
    return markedSource;
  }

  private recordInvocation(record: {
    mutantId: string;
    startedAt: string;
    durationMs: number;
    retries: number;
    outcome: string;
    reason?: string;
  }): void {
    let records: typeof record[] = [];
    if (fs.existsSync(this.invocationRecordsPath)) {
      const loaded = JSON.parse(fs.readFileSync(this.invocationRecordsPath, 'utf8'));
      if (!Array.isArray(loaded)) {
        throw new Error('runs/tirion-invocations.json must contain an array.');
      }
      records = loaded;
    }
    records.push(record);
    writeJsonAtomically(this.invocationRecordsPath, records);
  }
}
