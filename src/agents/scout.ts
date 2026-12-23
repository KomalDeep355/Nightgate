import * as fs from 'fs';
import * as path from 'path';
import { createHash } from 'crypto';
import { execFileSync } from 'child_process';
import { writeJsonAtomically } from './checkpoint';

interface Mutant {
  id: string;
  strykerId: string;
  file: string;
  mutatorName: string;
  status: string;
  description?: string;
  details?: string;
  branch?: string;
  location?: unknown;
  replacement?: string;
  afterStatus?: string;
  candidateMutationStatus?: string;
  commitSha?: string;
  currentStage?: string;
  taskStatus?: string;
  generatedTestPath?: string;
  lastSuccessfulOperation?: string;
  lastVerificationResult?: {
    passed: boolean;
    reason?: string;
    timestamp: string;
  };
  retryCount?: number;
  updatedAt?: string;
  omegaTaskIds?: string[];
}

interface Checkpoint {
  lastIndex: number;
  mutants: Mutant[];
  timestamp: string;
  inProgressIndex?: number;
  currentMutantId?: string;
  lastCompletedMutantId?: string;
  recoveryEvents?: number;
  beforeMutationScore?: number;
  afterMutationScore?: number;
  mutationTotal?: number;
  mutationKilled?: number;
  afterMutationTotal?: number;
  afterMutationKilled?: number;
  branchesMerged?: Array<{ mutantId: string; branch: string; commitSha: string }>;
}

interface MutationReport {
  files?: Record<string, { mutants?: MutationReportMutant[] }>;
}

interface MutationReportMutant {
  id: string | number;
  mutatorName?: string;
  status?: string;
  description?: string;
  replacement?: string;
  location?: unknown;
}

type StrykerRunner = (targetRepo: string) => void;

const executeStryker: StrykerRunner = targetRepo => {
  const npmCliPath = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const systemRoot = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows';
  const safePath = process.platform === 'win32'
    ? `${path.join(systemRoot, 'System32')};${path.join(systemRoot, 'System32', 'Wbem')};${path.dirname(process.execPath)}`
    : `${path.dirname(process.execPath)}:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin`;
  const env = {
    ...process.env,
    PATH: safePath,
    SystemRoot: systemRoot,
    WINDIR: process.env.WINDIR || systemRoot
  };
  execFileSync(npmCliPath, ['exec', 'stryker', 'run', '--reporters', 'json'], {
    cwd: targetRepo,
    stdio: 'inherit',
    windowsHide: true,
    env,
    shell: process.platform === 'win32'
  });
};

export class ScoutAgent {
  private logPath: string;
  private checkpointPath: string;
  private targetRepo: string;
  private runStryker: StrykerRunner;

  constructor(
    targetRepo: string = process.env.TARGET_REPO_PATH || '../target-repo',
    checkpointPath: string = path.resolve('runs/checkpoint.json'),
    runStryker: StrykerRunner = executeStryker
  ) {
    this.targetRepo = targetRepo;
    this.logPath = path.resolve('runs/night-shift.log');
    this.checkpointPath = checkpointPath;
    this.runStryker = runStryker;
    fs.mkdirSync('runs', { recursive: true });
  }

  private log(message: string): void {
    const timestamp = new Date().toISOString();
    const entry = `[${timestamp}] [SCOUT] ${message}\n`;
    console.log(entry.trim());
    fs.appendFileSync(this.logPath, entry);
  }

  public async runMutationTesting(): Promise<Mutant[]> {
    this.log(`Running npx stryker run in ${this.targetRepo}`);
    const checkpoint = this.readCheckpoint();
    delete checkpoint.afterMutationScore;
    delete checkpoint.afterMutationTotal;
    delete checkpoint.afterMutationKilled;
    checkpoint.inProgressIndex = 0;
    checkpoint.timestamp = new Date().toISOString();
    writeJsonAtomically(this.checkpointPath, checkpoint);

    const report = this.runStrykerAndReadMutationReport();
    const mutations = this.flattenReport(report);
    const total = mutations.length;
    const killed = mutations.filter(mutant => mutant.status === 'Killed').length;
    const survivors = mutations.filter(mutant => mutant.status === 'Survived');
    const previousById = new Map(checkpoint.mutants.map(mutant => [mutant.id, mutant]));

    checkpoint.mutants = mutations.map(mutation => {
      const previous = previousById.get(mutation.id);
      return {
        ...mutation,
        ...(previous && ['Writing', 'Written', 'Verifying', 'Verified', 'Merged', 'Quarantined', 'Failed'].includes(previous.status)
          ? {
              status: previous.status,
              details: previous.details,
              branch: previous.branch,
              commitSha: previous.commitSha,
              currentStage: previous.currentStage,
              taskStatus: previous.taskStatus,
              generatedTestPath: previous.generatedTestPath,
              lastSuccessfulOperation: previous.lastSuccessfulOperation,
              lastVerificationResult: previous.lastVerificationResult,
              candidateMutationStatus: previous.candidateMutationStatus,
              retryCount: previous.retryCount,
              updatedAt: previous.updatedAt,
              omegaTaskIds: previous.omegaTaskIds
            }
          : {}),
      };
    });
    checkpoint.lastIndex = mutations.length;
    checkpoint.beforeMutationScore = total === 0 ? 0 : (killed / total) * 100;
    checkpoint.mutationTotal = total;
    checkpoint.mutationKilled = killed;
    delete checkpoint.inProgressIndex;
    checkpoint.timestamp = new Date().toISOString();
    writeJsonAtomically(this.checkpointPath, checkpoint);

    this.log(
      `Stryker reported ${total} mutants, ${killed} killed, ` +
      `${survivors.length} survived; mutation score ${checkpoint.beforeMutationScore.toFixed(2)}%`
    );
    return checkpoint.mutants.filter(mutant =>
      survivors.some(survivor => survivor.id === mutant.id) &&
      !['Merged', 'Quarantined', 'Failed'].includes(mutant.status)
    );
  }

  public runFinalMutationCheck(): void {
    this.log(`Running final npx stryker run in ${this.targetRepo}`);
    const mutations = this.flattenReport(this.runStrykerAndReadMutationReport());
    const total = mutations.length;
    const killed = mutations.filter(mutant => mutant.status === 'Killed').length;
    const checkpoint = this.readCheckpoint();
    const afterById = new Map(mutations.map(mutant => [mutant.id, mutant.status]));

    checkpoint.mutants = checkpoint.mutants.map(mutant => ({
      ...mutant,
      afterStatus: afterById.get(mutant.id) || 'MissingFromFinalReport'
    }));
    checkpoint.afterMutationScore = total === 0 ? 0 : (killed / total) * 100;
    checkpoint.afterMutationTotal = total;
    checkpoint.afterMutationKilled = killed;
    checkpoint.timestamp = new Date().toISOString();
    writeJsonAtomically(this.checkpointPath, checkpoint);
    this.log(
      `Final Stryker score ${checkpoint.afterMutationScore.toFixed(2)}% ` +
      `(${killed}/${total} mutants killed)`
    );
  }

  public updateMutantStatus(id: string, status: string, details?: string, branch?: string): void {
    const checkpoint = this.readCheckpoint();
    const mutant = checkpoint.mutants.find(candidate => candidate.id === id);
    if (!mutant) {
      throw new Error(`Mutant ${id} is not present in checkpoint.json`);
    }
    mutant.status = status;
    mutant.taskStatus = status.toLowerCase();
    mutant.updatedAt = new Date().toISOString();
    if (details) {
      mutant.details = details;
    }
    if (branch) {
      mutant.branch = branch;
    }
    checkpoint.timestamp = new Date().toISOString();
    writeJsonAtomically(this.checkpointPath, checkpoint);
  }

  public markMutantInProgress(id: string): void {
    const checkpoint = this.readCheckpoint();
    const index = checkpoint.mutants.findIndex(mutant => mutant.id === id);
    if (index < 0) throw new Error(`Mutant ${id} is not present in checkpoint.json`);
    checkpoint.inProgressIndex = index;
    checkpoint.currentMutantId = id;
    checkpoint.timestamp = new Date().toISOString();
    writeJsonAtomically(this.checkpointPath, checkpoint);
  }

  public markMutantComplete(id: string): void {
    const checkpoint = this.readCheckpoint();
    if (!checkpoint.mutants.some(mutant => mutant.id === id)) {
      throw new Error(`Mutant ${id} is not present in checkpoint.json`);
    }
    checkpoint.lastCompletedMutantId = id;
    delete checkpoint.inProgressIndex;
    delete checkpoint.currentMutantId;
    checkpoint.timestamp = new Date().toISOString();
    writeJsonAtomically(this.checkpointPath, checkpoint);
  }

  public runCandidateMutationCheck(id: string): { status: string; passed: boolean } {
    const checkpoint = this.readCheckpoint();
    const mutant = checkpoint.mutants.find(candidate => candidate.id === id);
    if (!mutant) throw new Error(`Mutant ${id} is not present in checkpoint.json`);
    const report = this.flattenReport(this.runStrykerAndReadMutationReport());
    const matching = report.find(candidate =>
      candidate.strykerId === mutant.strykerId && candidate.file === mutant.file
    );
    const status = matching?.status || 'MissingFromCandidateReport';
    mutant.candidateMutationStatus = status;
    mutant.lastVerificationResult = {
      passed: status === 'Killed',
      reason: status === 'Killed'
        ? undefined
        : `Intended mutant ${mutant.strykerId} was ${status}, not Killed, in the candidate report.`,
      timestamp: new Date().toISOString()
    };
    checkpoint.timestamp = new Date().toISOString();
    writeJsonAtomically(this.checkpointPath, checkpoint);
    return { status, passed: status === 'Killed' };
  }

  public updateMutantWorkflow(
    id: string,
    update: Partial<Pick<Mutant,
      'currentStage' | 'generatedTestPath' | 'lastSuccessfulOperation' |
      'lastVerificationResult' | 'retryCount' | 'omegaTaskIds' | 'taskStatus'
    >>
  ): void {
    const checkpoint = this.readCheckpoint();
    const mutant = checkpoint.mutants.find(candidate => candidate.id === id);
    if (!mutant) throw new Error(`Mutant ${id} is not present in checkpoint.json`);
    Object.assign(mutant, update, { updatedAt: new Date().toISOString() });
    checkpoint.timestamp = new Date().toISOString();
    writeJsonAtomically(this.checkpointPath, checkpoint);
  }

  public recordRecoveryEvent(): void {
    const checkpoint = this.readCheckpoint();
    checkpoint.recoveryEvents = (checkpoint.recoveryEvents || 0) + 1;
    checkpoint.timestamp = new Date().toISOString();
    writeJsonAtomically(this.checkpointPath, checkpoint);
  }

  public getCheckpointMutants(): Mutant[] {
    return this.readCheckpoint().mutants;
  }

  public recordMerge(id: string, branch: string, commitSha: string): void {
    const checkpoint = this.readCheckpoint();
    const mutant = checkpoint.mutants.find(candidate => candidate.id === id);
    if (!mutant) {
      throw new Error(`Mutant ${id} is not present in checkpoint.json`);
    }
    mutant.status = 'Merged';
    mutant.taskStatus = 'merged';
    mutant.currentStage = 'completed';
    mutant.lastSuccessfulOperation = 'fast-forward merge';
    mutant.updatedAt = new Date().toISOString();
    mutant.branch = branch;
    mutant.commitSha = commitSha;
    checkpoint.branchesMerged = checkpoint.branchesMerged || [];
    if (!checkpoint.branchesMerged.some(record => record.mutantId === id)) {
      checkpoint.branchesMerged.push({ mutantId: id, branch, commitSha });
    }
    checkpoint.timestamp = new Date().toISOString();
    writeJsonAtomically(this.checkpointPath, checkpoint);
  }

  private readCheckpoint(): Checkpoint {
    if (!fs.existsSync(this.checkpointPath)) {
      return {
        lastIndex: 0,
        mutants: [],
        timestamp: new Date().toISOString(),
        recoveryEvents: 0,
        branchesMerged: []
      };
    }
    const loaded = JSON.parse(fs.readFileSync(this.checkpointPath, 'utf8')) as Checkpoint;
    if (!loaded || !Array.isArray(loaded.mutants) || !Number.isInteger(loaded.lastIndex)) {
      throw new Error('checkpoint.json is invalid; refusing to overwrite it.');
    }
    return loaded;
  }

  private readMutationReport(): MutationReport {
    const reportPath = path.join(this.targetRepo, 'reports', 'mutation', 'mutation.json');
    if (!fs.existsSync(reportPath)) {
      throw new Error(`Stryker completed without producing ${reportPath}`);
    }
    const report = JSON.parse(fs.readFileSync(reportPath, 'utf8')) as MutationReport;
    if (!report || !report.files || typeof report.files !== 'object') {
      throw new Error('Stryker mutation.json has no valid files object.');
    }
    return report;
  }

  private runStrykerAndReadMutationReport(): MutationReport {
    const reportPath = path.join(this.targetRepo, 'reports', 'mutation', 'mutation.json');
    const priorContent = fs.existsSync(reportPath)
      ? fs.readFileSync(reportPath, 'utf8')
      : undefined;
    const priorModified = fs.existsSync(reportPath)
      ? fs.statSync(reportPath).mtimeMs
      : undefined;
    const startedAt = Date.now();

    try {
      this.runStryker(this.targetRepo);
    } catch (error) {
      if (!fs.existsSync(reportPath)) {
        throw error;
      }
      const currentStats = fs.statSync(reportPath);
      const currentContent = fs.readFileSync(reportPath, 'utf8');
      const reportWasRefreshed =
        currentStats.mtimeMs >= startedAt - 1000 &&
        (priorModified === undefined ||
          currentStats.mtimeMs > priorModified ||
          currentContent !== priorContent);
      if (!reportWasRefreshed) {
        throw error;
      }
      this.log(`Stryker exited non-zero after writing a fresh JSON report; processing actual results: ${error}`);
    }

    return this.readMutationReport();
  }

  private flattenReport(report: MutationReport): Mutant[] {
    const mutants: Mutant[] = [];
    for (const [file, fileReport] of Object.entries(report.files || {})) {
      if (!fileReport || !Array.isArray(fileReport.mutants)) {
        throw new Error(`Stryker report entry for ${file} has no mutants array.`);
      }
      for (const mutation of fileReport.mutants) {
        if (
          mutation.id === undefined ||
          typeof mutation.status !== 'string' ||
          typeof mutation.mutatorName !== 'string'
        ) {
          throw new Error(`Stryker report contains an invalid mutant entry for ${file}.`);
        }
        const strykerId = String(mutation.id);
        const id = `mut_${createHash('sha1')
          .update(`${file}:${strykerId}`)
          .digest('hex')
          .slice(0, 12)}`;
        mutants.push({
          id,
          strykerId,
          file: file.replace(/\\/g, '/'),
          mutatorName: mutation.mutatorName,
          status: mutation.status,
          description: mutation.description || mutation.replacement || mutation.mutatorName,
          replacement: mutation.replacement,
          location: mutation.location
        });
      }
    }
    return mutants;
  }
}
