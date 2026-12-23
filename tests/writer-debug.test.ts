import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { WriterAgent } from '../src/agents/writer';

describe('WriterAgent diagnostic artifacts', () => {
  let temporaryDirectory: string;
  let originalDirectory: string;
  let previousCooldown: string | undefined;

  beforeEach(() => {
    temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'nightgate-writer-test-'));
    originalDirectory = process.cwd();
    process.chdir(temporaryDirectory);
    previousCooldown = process.env.COOLDOWN_MS;
    process.env.COOLDOWN_MS = '0';
  });

  afterEach(() => {
    process.chdir(originalDirectory);
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
    if (previousCooldown === undefined) delete process.env.COOLDOWN_MS;
    else process.env.COOLDOWN_MS = previousCooldown;
  });

  test('saves the raw response and records TypeScript syntax diagnostics', async () => {
    const rawResponse = "describe('broken', () => {\n  it('fails', () => { expect(true).toBe(true);";
    const writer = new WriterAgent(
      path.join(temporaryDirectory, 'target'),
      async () => rawResponse,
      async () => undefined
    );

    expect(await writer.writeUnitTestForMutant({
      id: 'mut_debug',
      file: 'src/example.ts',
      mutatorName: 'BinaryOperator',
      status: 'Survived'
    })).toBe(false);

    expect(fs.readFileSync(path.join('runs', 'tirion-output-mut_debug.txt'), 'utf8'))
      .toBe(rawResponse);
    const invocations = JSON.parse(fs.readFileSync(path.join('runs', 'tirion-invocations.json'), 'utf8'));
    expect(invocations[0].reason).toContain('Line 3, Column 47:');
    expect(invocations[0].reason).toContain("'}' expected.");
  });

  test('validates the first source block when Tirion returns multiple fenced blocks', async () => {
    const rawResponse = [
      '```typescript',
      "describe('valid', () => { test('works', () => expect(true).toBe(true)); });",
      '```',
      '',
      '```typescript',
      'import { broken } from module;',
      '```'
    ].join('\n');
    const targetRepo = path.join(temporaryDirectory, 'target');
    const writer = new WriterAgent(targetRepo, async () => rawResponse, async () => undefined);

    expect(await writer.writeUnitTestForMutant({
      id: 'mut_fences',
      file: 'src/example.ts',
      mutatorName: 'BinaryOperator',
      status: 'Survived'
    })).toBe(true);

    const generatedTest = fs.readFileSync(
      path.join(targetRepo, 'tests', 'test_mut_fences.test.ts'),
      'utf8'
    );
    expect(generatedTest).toContain("describe('valid'");
    expect(generatedTest).not.toContain('from module');
  });
});
