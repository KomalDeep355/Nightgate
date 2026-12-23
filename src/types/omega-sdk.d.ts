declare module '@future-agi/omega-sdk' {
  export interface OmegaSocietyMember {
    role?: string;
    process: { id: string };
  }

  export interface OmegaAssignment {
    status: 'assigned' | 'accepted' | 'in_progress' | 'completed' | 'handed_off' | 'dropped';
  }

  export interface OmegaSocietyScheduler {
    listAssignments(filter?: { workItemId?: string }): readonly OmegaAssignment[];
    acceptAssignment(workItemId: string): OmegaAssignment;
    startAssignment(workItemId: string): OmegaAssignment;
  }

  export interface OmegaAgentProcessResult<T> {
    record: { status: string };
    value?: T;
    error?: Error;
  }

  export interface OmegaHarnessHandle {
    os: { society(societyId: string): OmegaSocietyScheduler };
    defineSociety(definition: {
      name: string;
      members: readonly { name: string; duty?: string; capacity?: number }[];
    }): {
      societyId: string;
      roster(): readonly OmegaSocietyMember[];
      assign(work: { id: string; description: string }, options: { memberId: string }): { workItemId: string };
      complete(workItemId: string, options?: { evidenceRefs?: readonly string[] }): void;
    };
    defineAgentProcess<T>(definition: {
      name: string;
      duty: string;
      societyId: string;
      main(): T | Promise<T>;
    }): { start(): Promise<OmegaAgentProcessResult<T>> };
    stop(): Promise<void>;
  }

  export function defineHarness(config: {
    name: string;
    rootDir: string;
    sandbox: 'local';
  }): { start(): Promise<OmegaHarnessHandle> };
}
