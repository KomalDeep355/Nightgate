import * as fs from 'fs';
import * as path from 'path';
import { defineHarness, type OmegaHarnessHandle } from '@future-agi/omega-sdk';
import { writeJsonAtomically } from './checkpoint';

type OmegaAgentRole = 'scout' | 'intruder' | 'writer' | 'warden' | 'verifier' | 'integrator';
type TaskStatus = 'pending' | 'running' | 'succeeded' | 'failed';

interface OmegaTaskRecord {
  id: string;
  mutantId: string;
  role: OmegaAgentRole;
  stage: string;
  status: TaskStatus;
  attempts: number;
  updatedAt: string;
  output?: unknown;
  error?: string;
}

interface OmegaTaskLedger {
  tasks: Record<string, OmegaTaskRecord>;
}

const ROLES: readonly OmegaAgentRole[] = ['scout', 'intruder', 'writer', 'warden', 'verifier', 'integrator'];
const ROLE_CAPACITY = 8;

export class OmegaCoordinator {
  private readonly rootDir: string;
  private readonly resultsPath: string;
  private harness?: OmegaHarnessHandle;
  private society?: ReturnType<OmegaHarnessHandle['defineSociety']>;

  constructor(rootDir: string = path.resolve('runs/omega')) {
    this.rootDir = rootDir;
    this.resultsPath = path.join(rootDir, 'task-results.json');
  }

  public async start(): Promise<void> {
    const definition = defineHarness({
      name: 'nightgate',
      rootDir: this.rootDir,
      sandbox: 'local'
    });
    this.harness = await definition.start();
    this.society = this.harness.defineSociety({
      name: 'nightgate-mutants',
      members: ROLES.map(name => ({
        name,
        duty: `Execute the deterministic ${name} stage for a mutant workflow`,
        capacity: ROLE_CAPACITY
      }))
    });
    this.resetFailedTasksForResume();
  }

  public async runTask<T>(
    mutantId: string,
    role: OmegaAgentRole,
    description: string,
    operation: () => T | Promise<T>,
    retryFailed: boolean = false,
    stage: string = role
  ): Promise<T> {
    if (!this.harness || !this.society) {
      throw new Error('OmegaCoordinator.start() must complete before dispatch.');
    }

    const id = this.taskId(mutantId, stage);
    const ledger = this.readLedger();
    const recorded = ledger.tasks[id];
    if (recorded?.status === 'failed' && (!retryFailed || recorded.attempts >= 2)) {
      throw new Error(`Omega task ${id} previously failed and is not retryable: ${recorded.error || 'unknown error'}`);
    }

    const scheduler = this.harness.os.society(this.society.societyId);
    let assignment = scheduler.listAssignments({ workItemId: id })[0];
    if (!assignment) {
      const owner = this.society.roster().find(member => member.role === role);
      if (!owner) {
        throw new Error(`Omega society has no member for role ${role}.`);
      }
      this.society.assign({ id, description }, { memberId: owner.process.id });
      assignment = scheduler.listAssignments({ workItemId: id })[0];
    }
    if (!assignment) {
      throw new Error(`Omega did not persist assignment ${id}.`);
    }
    if (assignment.status === 'completed' && recorded?.status !== 'succeeded') {
      throw new Error(`Omega assignment ${id} is complete but its output record is missing.`);
    }
    if (assignment.status === 'dropped' || assignment.status === 'handed_off') {
      throw new Error(`Omega assignment ${id} is terminal (${assignment.status}) and cannot be retried.`);
    }
    if (recorded?.status === 'succeeded') {
      if (assignment.status === 'completed') {
        return recorded.output as T;
      }
      if (assignment.status === 'assigned') {
        scheduler.acceptAssignment(id);
        scheduler.startAssignment(id);
      } else if (assignment.status === 'accepted') {
        scheduler.startAssignment(id);
      }
      this.society.complete(id, { evidenceRefs: [`omega-task:${id}`] });
      return recorded.output as T;
    }
    if (assignment.status === 'assigned') {
      scheduler.acceptAssignment(id);
      assignment = scheduler.startAssignment(id);
    } else if (assignment.status === 'accepted') {
      assignment = scheduler.startAssignment(id);
    }

    const attemptRecord: OmegaTaskRecord = {
      id,
      mutantId,
      role,
      stage,
      status: 'running',
      attempts: (recorded?.attempts || 0) + 1,
      updatedAt: new Date().toISOString()
    };
    ledger.tasks[id] = attemptRecord;
    writeJsonAtomically(this.resultsPath, ledger);

    const process = this.harness.defineAgentProcess<T>({
      name: `nightgate-${role}-${stage}-${mutantId}`,
      duty: description,
      societyId: this.society.societyId,
      main: async () => operation()
    });

    try {
      const result = await process.start();
      if (result.record.status !== 'stopped' || result.error) {
        throw result.error || new Error(`Omega process ended with status ${result.record.status}.`);
      }
      const output = result.value;
      ledger.tasks[id] = {
        ...attemptRecord,
        status: 'succeeded',
        output: output === undefined ? null : output,
        updatedAt: new Date().toISOString()
      };
      writeJsonAtomically(this.resultsPath, ledger);
      this.society.complete(id, { evidenceRefs: [`omega-task:${id}`] });
      return output as T;
    } catch (error) {
      ledger.tasks[id] = {
        ...attemptRecord,
        status: 'failed',
        error: String(error),
        updatedAt: new Date().toISOString()
      };
      writeJsonAtomically(this.resultsPath, ledger);
      throw error;
    }
  }

  public getTaskRecords(): readonly OmegaTaskRecord[] {
    return Object.values(this.readLedger().tasks);
  }

  public async stop(): Promise<void> {
    const harness = this.harness;
    this.harness = undefined;
    this.society = undefined;
    if (harness) {
      await harness.stop();
    }
  }

  private taskId(mutantId: string, stage: string): string {
    const safeId = mutantId.replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 100);
    const safeStage = stage.replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 40);
    return `mutant-${safeId}-${safeStage}`;
  }

  private resetFailedTasksForResume(): void {
    const ledger = this.readLedger();
    let changed = false;
    for (const task of Object.values(ledger.tasks)) {
      if (task.status !== 'failed') continue;
      task.status = 'pending';
      delete task.error;
      task.updatedAt = new Date().toISOString();
      changed = true;
    }
    if (changed) {
      writeJsonAtomically(this.resultsPath, ledger);
    }
  }

  private readLedger(): OmegaTaskLedger {
    if (!fs.existsSync(this.resultsPath)) {
      return { tasks: {} };
    }
    const value = JSON.parse(fs.readFileSync(this.resultsPath, 'utf8')) as OmegaTaskLedger;
    if (!value || typeof value.tasks !== 'object' || Array.isArray(value.tasks)) {
      throw new Error('Omega task results file is malformed; refusing to overwrite it.');
    }
    return value;
  }
}
