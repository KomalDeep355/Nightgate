import * as fs from 'fs';
import * as path from 'path';
import * as https from 'https';
import { execFileSync } from 'child_process';

interface SonarCondition {
  metricKey?: string;
  status?: string;
  actualValue?: string | number;
}

interface SonarQubeStatus {
  status: string;
  conditions: SonarCondition[];
  analysisId?: string;
  analysisRevision?: string;
}

type SonarStatusFetcher = (expectedRevision?: string) => Promise<SonarQubeStatus>;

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

  public async verifyAndCheckSonar(expectedRevision?: string): Promise<{ passed: boolean; reason?: string }> {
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
      const systemRoot = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows';
      const defaultPath = process.platform === 'win32'
        ? `${path.join(systemRoot, 'System32')};${path.join(systemRoot, 'System32', 'Wbem')};${path.dirname(process.execPath)}`
        : `${path.dirname(process.execPath)}:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin`;

      const allowedEnvironmentKeys = [
        'Path', 'PATH', 'SystemRoot', 'WINDIR', 'ComSpec', 'PATHEXT',
        'TEMP', 'TMP', 'TMPDIR', 'HOME', 'USERPROFILE',
        'APPDATA', 'LOCALAPPDATA', 'CI'
      ];
      for (const key of allowedEnvironmentKeys) {
        const value = process.env[key] ?? process.env[key.toUpperCase()] ?? process.env[key.toLowerCase()];
        if (value !== undefined) {
          sanitizedEnv[key] = value;
        }
      }
      sanitizedEnv['PATH'] = sanitizedEnv['PATH'] || sanitizedEnv['Path'] || defaultPath;
      delete sanitizedEnv['Path'];

      this.log('Executing target test suite in sanitized environment...');
      try {
        const isWin = process.platform === 'win32';
        const npmCliPath = isWin ? 'npm.cmd' : 'npm';
        execFileSync(npmCliPath, ['test'], {
          cwd: this.targetRepo,
          env: sanitizedEnv,
          stdio: 'pipe',
          timeout: 30 * 60 * 1000,
          shell: isWin ? true : false
        });
      } catch (testError) {
        const reason = `Test suite failed in stripped environment: ${testError}`;
        this.log(reason);
        return { passed: false, reason };
      }

      const sonarStatus = await this.fetchStatus(expectedRevision);
      if (expectedRevision && sonarStatus.analysisRevision !== expectedRevision) {
        const reason = `SonarQube analysis revision mismatch: expected ${expectedRevision}, ` +
          `received ${sonarStatus.analysisRevision || 'missing'}.`;
        this.log(reason);
        return { passed: false, reason };
      }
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
    const analysesUrl = new URL('/api/project_analyses/search', host);
    if (analysesUrl.protocol !== 'https:') {
      throw new Error('SonarQube API URL must use HTTPS.');
    }
    analysesUrl.searchParams.set('project', projectKey);
    analysesUrl.searchParams.set('ps', '1');

    const requestJson = <T>(url: URL): Promise<T> => new Promise<T>((resolve, reject) => {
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
            resolve(JSON.parse(body) as T);
          } catch (error) {
            reject(new Error(`Invalid SonarQube API response from ${url.pathname}: ${error}`));
          }
        });
      });

      request.setTimeout(15000, () => {
        request.destroy(new Error('SonarQube API request timed out.'));
      });
      request.on('error', reject);
    });

    const analysisResponse = await requestJson<{
      analyses?: Array<{ key?: string; revision?: string }>;
    }>(analysesUrl);
    const latestAnalysis = analysisResponse.analyses?.[0];
    if (!latestAnalysis?.key || !latestAnalysis.revision) {
      throw new Error('SonarQube has no latest analysis with an SCM revision.');
    }

    const qualityGateUrl = new URL('/api/qualitygates/project_status', host);
    qualityGateUrl.searchParams.set('analysisId', latestAnalysis.key);
    const qualityResponse = await requestJson<{
      projectStatus?: { status?: string; conditions?: SonarCondition[] };
    }>(qualityGateUrl);
    const projectStatus = qualityResponse.projectStatus;
    if (!projectStatus || typeof projectStatus.status !== 'string' || !Array.isArray(projectStatus.conditions)) {
      throw new Error('SonarQube API response is missing project status conditions.');
    }
    return {
      status: projectStatus.status,
      conditions: projectStatus.conditions,
      analysisId: latestAnalysis.key,
      analysisRevision: latestAnalysis.revision
    };
  }
}
