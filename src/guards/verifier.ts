import * as fs from 'fs';
import * as path from 'path';
import * as https from 'https';
import { execSync } from 'child_process';

interface SonarCondition {
  metricKey?: string;
  status?: string;
  actualValue?: string | number;
}

interface SonarQubeStatus {
  status: string;
  conditions: SonarCondition[];
}

type SonarStatusFetcher = () => Promise<SonarQubeStatus>;

export class VerifierGuard {
  private logPath: string;
  private targetRepo: string;
  private fetchStatus: SonarStatusFetcher;

  constructor(
    targetRepo: string = process.env.TARGET_REPO_PATH || '../target-repo',
    fetchStatus?: SonarStatusFetcher
  ) {
    this.targetRepo = targetRepo;
    this.logPath = path.resolve('runs/night-shift.log');
    this.fetchStatus = fetchStatus || (() => this.fetchSonarQubeStatus());
    fs.mkdirSync('runs', { recursive: true });
  }

  private log(message: string) {
    const timestamp = new Date().toISOString();
    const entry = `[${timestamp}] [VERIFIER] ${message}\n`;
    console.log(entry.trim());
    fs.appendFileSync(this.logPath, entry);
  }

  public async verifyAndCheckSonar(): Promise<{ passed: boolean; reason?: string }> {
    this.log('Running tests in a stripped environment and checking SonarQube Cloud');

    try {
      const packagePath = path.join(this.targetRepo, 'package.json');
      if (!fs.existsSync(packagePath)) {
        return { passed: false, reason: 'Target repo package.json not found; test suite cannot be verified.' };
      }

      const packageJson = JSON.parse(fs.readFileSync(packagePath, 'utf8'));
      if (!packageJson.scripts || typeof packageJson.scripts.test !== 'string') {
        return { passed: false, reason: 'Target repo does not define a test script; verification failed closed.' };
      }

      const sanitizedEnv: NodeJS.ProcessEnv = {};
      const allowedEnvironmentKeys = [
        'PATH', 'SystemRoot', 'WINDIR', 'ComSpec', 'PATHEXT',
        'TEMP', 'TMP', 'TMPDIR', 'HOME', 'USERPROFILE',
        'APPDATA', 'LOCALAPPDATA', 'CI'
      ];
      for (const key of allowedEnvironmentKeys) {
        const value = process.env[key];
        if (value !== undefined) {
          sanitizedEnv[key] = value;
        }
      }

      this.log('Executing target test suite in sanitized environment...');
      try {
        execSync('npm test', {
          cwd: this.targetRepo,
          env: sanitizedEnv,
          stdio: 'pipe',
          timeout: 30 * 60 * 1000
        });
      } catch (testError) {
        const reason = `Test suite failed in stripped environment: ${testError}`;
        this.log(reason);
        return { passed: false, reason };
      }

      const sonarStatus = await this.fetchStatus();
      const conditions = new Map(
        sonarStatus.conditions.map(condition => [condition.metricKey, condition])
      );
      const newBugs = conditions.get('new_bugs');
      const newVulnerabilities = conditions.get('new_vulnerabilities');
      const hasNoNewIssues = [newBugs, newVulnerabilities].every(condition =>
        condition !== undefined &&
        condition.status === 'OK' &&
        Number(condition.actualValue) === 0
      );

      if (sonarStatus.status !== 'OK' || !hasNoNewIssues) {
        const reason = `SonarQube Cloud quality gate failed: status=${sonarStatus.status}, ` +
          `new_bugs=${newBugs?.actualValue ?? 'missing'}, ` +
          `new_vulnerabilities=${newVulnerabilities?.actualValue ?? 'missing'}.`;
        this.log(reason);
        return { passed: false, reason };
      }

      this.log('Test suite passed and SonarQube Cloud reports OK with zero new bugs and vulnerabilities.');
      return { passed: true };
    } catch (error) {
      const reason = `Verifier error: ${error}`;
      this.log(reason);
      return { passed: false, reason };
    }
  }

  private async fetchSonarQubeStatus(): Promise<SonarQubeStatus> {
    const token = process.env.SONAR_TOKEN;
    const projectKey = process.env.SONAR_PROJECT_KEY;
    if (!token || !projectKey) {
      throw new Error('SONAR_TOKEN and SONAR_PROJECT_KEY are required.');
    }

    const host = process.env.SONAR_HOST_URL || 'https://sonarcloud.io';
    const url = new URL('/api/qualitygates/project_status', host);
    if (url.protocol !== 'https:') {
      throw new Error('SonarQube API URL must use HTTPS.');
    }
    url.searchParams.set('projectKey', projectKey);

    return new Promise<SonarQubeStatus>((resolve, reject) => {
      const request = https.get(url, {
        headers: {
          Authorization: `Basic ${Buffer.from(`${token}:`).toString('base64')}`,
          Accept: 'application/json'
        }
      }, response => {
        let body = '';
        response.setEncoding('utf8');
        response.on('data', chunk => { body += chunk; });
        response.on('end', () => {
          if (response.statusCode !== 200) {
            reject(new Error(`SonarQube API returned HTTP ${response.statusCode}.`));
            return;
          }
          try {
            const data = JSON.parse(body);
            const projectStatus = data.projectStatus;
            if (
              !projectStatus ||
              typeof projectStatus.status !== 'string' ||
              !Array.isArray(projectStatus.conditions)
            ) {
              reject(new Error('SonarQube API response is missing project status conditions.'));
              return;
            }
            resolve({
              status: projectStatus.status,
              conditions: projectStatus.conditions
            });
          } catch (error) {
            reject(new Error(`Invalid SonarQube API response: ${error}`));
          }
        });
      });

      request.setTimeout(15000, () => {
        request.destroy(new Error('SonarQube API request timed out.'));
      });
      request.on('error', reject);
    });
  }
}
