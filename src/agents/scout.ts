import * as fs from 'fs';
import * as nodePath from 'path';
import { createHash } from 'crypto';
import { execSync } from 'child_process';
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
  commitSha?: string;
}

interface Checkpoint {
  lastIndex: number;
  mutants: Mutant[];
  timestamp: string;
  inProgressIndex?: number;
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
  execSync('npx stryker run --reporters json', {
    cwd: targetRepo,
    stdio: 'inherit',
    windowsHide: true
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
              commitSha: previous.commitSha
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
      !['Merged', 'Verified', 'Quarantined', 'Failed'].includes(mutant.status)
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
    if (details) {
      mutant.details = details;
    }
    if (branch) {
      mutant.branch = branch;
    }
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
