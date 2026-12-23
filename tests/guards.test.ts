import { WardenGuard } from '../src/guards/warden';
import { VerifierGuard } from '../src/guards/verifier';
import * as fs from 'fs';
import * as path from 'path';
import { execFileSync } from 'child_process';

describe('NightGate Guards Unit Tests', () => {
  const targetRepo = path.resolve('../target-repo-test');

  const addPassingTestScript = (command: string = 'node -e "process.exit(0)"') => {
    fs.writeFileSync(
      path.join(targetRepo, 'package.json'),
      JSON.stringify({ scripts: { test: command } })
    );
  };

  const cleanConditions = [
    { metricKey: 'new_bugs', status: 'OK', actualValue: '0' },
    { metricKey: 'new_vulnerabilities', status: 'OK', actualValue: '0' }
  ];

  beforeEach(() => {
    fs.mkdirSync(path.join(targetRepo, 'tests'), { recursive: true });
    fs.mkdirSync(path.join(targetRepo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(targetRepo, 'src', 'baseline.ts'), 'export const baseline = true;\n');
    execFileSync('git', ['-C', targetRepo, 'init', '-b', 'main'], { stdio: 'pipe' });
    execFileSync('git', ['-C', targetRepo, 'config', 'user.name', 'NightGate Test'], { stdio: 'pipe' });
    execFileSync('git', ['-C', targetRepo, 'config', 'user.email', 'nightgate-test@localhost'], { stdio: 'pipe' });
    execFileSync('git', ['-C', targetRepo, 'config', 'core.autocrlf', 'false'], { stdio: 'pipe' });
    execFileSync('git', ['-C', targetRepo, 'add', '.'], { stdio: 'pipe' });
    execFileSync('git', ['-C', targetRepo, 'commit', '-m', 'Initial commit'], { stdio: 'pipe' });
  });

  afterEach(() => {
    try {
      fs.rmSync(targetRepo, { recursive: true, force: true });
    } catch (e) {}
  });

  test('Warden rejects test file importing fs', () => {
    const warden = new WardenGuard(targetRepo);
    const badTestPath = path.join(targetRepo, 'tests', 'bad.test.ts');
    fs.writeFileSync(badTestPath, `import * as fs from 'fs';\ndescribe('bad', () => { it('reads fs', () => { expect(true).toBe(true); }); });`);

    const result = warden.inspectAndValidate('mutant/test-branch', 'tests/bad.test.ts');
    expect(result.approved).toBe(false);
    expect(result.reason).toContain('fs');
  });

  test('Warden rejects test file reading process.env', () => {
    const warden = new WardenGuard(targetRepo);
    const badTestPath = path.join(targetRepo, 'tests', 'env.test.ts');
    fs.writeFileSync(badTestPath, `describe('env', () => { it('reads process.env', () => { expect(process.env.KEY).toBe('val'); }); });`);

    const result = warden.inspectAndValidate('mutant/env-branch', 'tests/env.test.ts');
    expect(result.approved).toBe(false);
    expect(result.reason).toContain('process.env');
  });

  test('Warden compares against main without relying on HEAD~1 history', () => {
    fs.writeFileSync(path.join(targetRepo, 'src', 'baseline.ts'), 'export const baseline = false;\n');
    const result = new WardenGuard(targetRepo).inspectAndValidate('mutant/single-commit');

    expect(result.approved).toBe(false);
    expect(result.reason).toContain('outside tests/');
    expect(result.changedFiles).toContain('src/baseline.ts');
  });

  test('Verifier blocks merge when SonarQube status is not OK', async () => {
    addPassingTestScript();
    const verifier = new VerifierGuard(targetRepo, async () => ({
      status: 'ERROR',
      conditions: cleanConditions
    }));

    const result = await verifier.verifyAndCheckSonar();
    expect(result.passed).toBe(false);
    expect(result.reason).toContain('SonarQube');
  });

  test('Verifier passes when tests pass and SonarQube status is OK', async () => {
    addPassingTestScript();
    const verifier = new VerifierGuard(targetRepo, async () => ({
      status: 'OK',
      conditions: cleanConditions
    }));

    const result = await verifier.verifyAndCheckSonar();
    expect(result.passed).toBe(true);
  });

  test('Verifier rejects SonarQube OK status with any new bug or vulnerability', async () => {
    addPassingTestScript();
    const verifier = new VerifierGuard(targetRepo, async () => ({
      status: 'OK',
      conditions: [
        { metricKey: 'new_bugs', status: 'ERROR', actualValue: '1' },
        { metricKey: 'new_vulnerabilities', status: 'OK', actualValue: '0' }
      ]
    }));

    const result = await verifier.verifyAndCheckSonar();
    expect(result.passed).toBe(false);
    expect(result.reason).toContain('new_bugs=1');
  });

  test('Verifier fails closed when there is no target test suite', async () => {
    const verifier = new VerifierGuard(targetRepo, async () => ({
      status: 'OK',
      conditions: cleanConditions
    }));

    const result = await verifier.verifyAndCheckSonar();
    expect(result.passed).toBe(false);
    expect(result.reason).toContain('package.json not found');
  });

  test('Verifier runs the target test script without inherited Sonar credentials', async () => {
    const previousSonarToken = process.env.SONAR_TOKEN;
    const previousDatabasePassword = process.env.DATABASE_PASSWORD;
    process.env.SONAR_TOKEN = 'must-not-reach-tests';
    process.env.DATABASE_PASSWORD = 'must-not-reach-tests';
    addPassingTestScript(
      'node -e "process.exit(process.env.SONAR_TOKEN || process.env.DATABASE_PASSWORD ? 1 : 0)"'
    );
    const verifier = new VerifierGuard(targetRepo, async () => ({
      status: 'OK',
      conditions: cleanConditions
    }));

    try {
      const result = await verifier.verifyAndCheckSonar();
      expect(result.passed).toBe(true);
    } finally {
      if (previousSonarToken === undefined) delete process.env.SONAR_TOKEN;
      else process.env.SONAR_TOKEN = previousSonarToken;
      if (previousDatabasePassword === undefined) delete process.env.DATABASE_PASSWORD;
      else process.env.DATABASE_PASSWORD = previousDatabasePassword;
    }
  });
});
