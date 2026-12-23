import * as fs from 'fs';
import * as path from 'path';

interface ReportRecord {
  [key: string]: unknown;
}

interface CheckpointData extends ReportRecord {
  mutants?: ReportRecord[];
  lastIndex?: number;
  recoveryEvents?: number;
  beforeMutationScore?: number;
  afterMutationScore?: number;
}

export class ReporterAgent {
  private logPath: string;
  private runsDir: string;

  constructor() {
    this.runsDir = path.resolve('runs');
    this.logPath = path.join(this.runsDir, 'night-shift.log');
    fs.mkdirSync(this.runsDir, { recursive: true });
  }

  public generateReports(): void {
    console.log('[REPORTER] Generating morning-report.md and morning-report.html...');

    const attacks = this.readJsonArray(path.join(this.runsDir, 'attacks.json'));
    const quarantine = this.readJsonArray(path.join(this.runsDir, 'quarantine.json'));
    const omegaTasks = this.readOmegaTasks(path.join(this.runsDir, 'omega', 'task-results.json'));
    const checkpoint = this.readCheckpoint(path.join(this.runsDir, 'checkpoint.json'));
    const mutants = Array.isArray(checkpoint.mutants) ? checkpoint.mutants : [];

    const blockedAttacks = attacks.filter(attack =>
      ['blocked', 'detected'].includes(String(attack.outcome || attack.status).toLowerCase())
    ).length;
    const quarantinedIds = new Set(
      quarantine.flatMap(record => Array.isArray(record.attackIds) ? record.attackIds : [])
    );
    const quarantinedAttacks = attacks.filter(attack =>
      String(attack.outcome || attack.status).toLowerCase() === 'quarantined' ||
      quarantinedIds.has(String(attack.attackId))
    ).length;
    const killedMutants = mutants.filter(mutant =>
      mutant.status === 'Killed' || mutant.afterStatus === 'Killed'
    ).length;
    const mergedBranches = mutants.filter(mutant => mutant.status === 'Merged').length;
    const notes = this.buildHonestNotes(mutants, attacks, omegaTasks);
    const reportData = {
      mutants: mutants.map(mutant => ({
        kind: 'Mutant',
        id: mutant.id || 'Unknown mutant',
        status: mutant.status || 'Unknown',
        category: this.categoryForStatus(String(mutant.status || '')),
        receipt: {
          ...mutant,
          diff: mutant.diff || mutant.details || 'No diff/forensic details were recorded.'
        }
      })),
      attacks: attacks.map(attack => ({
        kind: 'Intruder attack',
        id: attack.attackId || 'Unknown attack',
        status: attack.outcome || attack.status || 'Unknown',
        category: this.categoryForStatus(String(attack.outcome || attack.status || '')),
        receipt: {
          ...attack,
          relatedQuarantine: quarantine.filter(record =>
            record.attackId === attack.attackId ||
            record.branch === attack.attackId ||
            (Array.isArray(record.attackIds) && record.attackIds.includes(attack.attackId))
          )
        }
      })),
      workflowTasks: omegaTasks
    };

    const generatedAt = new Date().toISOString();
    const beforeScore = this.formatScore(checkpoint.beforeMutationScore);
    const afterScore = this.formatScore(checkpoint.afterMutationScore);
    const recoveryEvents = Number(checkpoint.recoveryEvents || 0);

    const markdownContent = `# NightGate Morning Report
Generated: ${generatedAt}

## Executive KPIs
- **Mutation score (before):** ${beforeScore}
- **Mutation score (after):** ${afterScore}
- **Mutants killed:** ${killedMutants} / ${mutants.length}
- **Branches merged:** ${mergedBranches}
- **Intruder attacks blocked:** ${blockedAttacks}
- **Intruder attacks quarantined:** ${quarantinedAttacks}
- **Crash-recovery events:** ${recoveryEvents}

## Honest Shift Notes
${notes.map(note => `- ${note}`).join('\n') || '- No failures, timeouts, or human-review items were recorded.'}

The HTML dashboard is self-contained and available in \`morning-report.html\`.
`;

    const safeData = JSON.stringify(reportData).replace(/</g, '\\u003c');
    const safeNotes = JSON.stringify(notes).replace(/</g, '\\u003c');
    const htmlContent = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="color-scheme" content="dark">
  <title>NightGate Morning Report</title>
  <style>
    :root { color-scheme: dark; font-family: system-ui, -apple-system, "Segoe UI", sans-serif; background: #0b1220; color: #e5edf8; }
    * { box-sizing: border-box; }
    body { margin: 0; padding: 32px clamp(16px, 4vw, 56px); }
    header { max-width: 1200px; margin: 0 auto 28px; }
    h1 { margin: 0 0 8px; color: #7dd3fc; font-size: clamp(2rem, 5vw, 3rem); }
    h2 { margin-top: 0; color: #bae6fd; }
    .muted { color: #9aaac0; }
    .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(190px, 1fr)); gap: 14px; max-width: 1200px; margin: 0 auto 28px; }
    .card, .notes, .results { background: #131e30; border: 1px solid #29384f; border-radius: 12px; padding: 18px; }
    .kpi-label { display: block; color: #9aaac0; font-size: .9rem; }
    .kpi-value { display: block; margin-top: 8px; font-size: 1.65rem; font-weight: 700; overflow-wrap: anywhere; }
    main { max-width: 1200px; margin: auto; }
    .tabs { display: flex; flex-wrap: wrap; gap: 8px; margin: 16px 0; }
    button { border: 1px solid #38506e; border-radius: 999px; padding: 8px 15px; color: #dbeafe; background: #17263b; cursor: pointer; }
    button[aria-pressed="true"] { border-color: #38bdf8; background: #075985; }
    .entry { margin: 10px 0; border: 1px solid #29384f; border-radius: 9px; background: #0e1828; }
    summary { cursor: pointer; padding: 14px 16px; }
    .status { color: #7dd3fc; font-weight: 650; }
    pre { margin: 0; padding: 16px; overflow: auto; white-space: pre-wrap; overflow-wrap: anywhere; background: #080e18; border-top: 1px solid #29384f; color: #cbd5e1; }
    .empty { color: #9aaac0; padding: 14px; }
    .notes li { margin: 8px 0; }
    @media (max-width: 600px) { body { padding: 22px 14px; } .kpi-value { font-size: 1.35rem; } }
  </style>
</head>
<body>
  <header>
    <h1>NightGate Morning Report</h1>
    <div class="muted">Generated ${generatedAt}</div>
  </header>
  <section class="grid" aria-label="Executive KPIs">
    <div class="card"><span class="kpi-label">Mutation score · Before → After</span><strong class="kpi-value">${beforeScore} → ${afterScore}</strong></div>
    <div class="card"><span class="kpi-label">Mutants killed</span><strong class="kpi-value">${killedMutants} / ${mutants.length}</strong></div>
    <div class="card"><span class="kpi-label">Branches merged</span><strong class="kpi-value">${mergedBranches}</strong></div>
    <div class="card"><span class="kpi-label">Intruder attacks · Blocked / Quarantined</span><strong class="kpi-value">${blockedAttacks} / ${quarantinedAttacks}</strong></div>
    <div class="card"><span class="kpi-label">Crash-recovery events</span><strong class="kpi-value">${recoveryEvents}</strong></div>
  </section>
  <main>
    <section class="notes">
      <h2>Honest Shift Notes</h2>
      <ul id="shift-notes"></ul>
    </section>
    <section class="results" aria-labelledby="receipts-title">
      <h2 id="receipts-title">Mutant &amp; Intruder Receipts</h2>
      <nav class="tabs" aria-label="Filter receipts">
        <button type="button" data-filter="all" aria-pressed="true">All</button>
        <button type="button" data-filter="merged" aria-pressed="false">Merged</button>
        <button type="button" data-filter="quarantined" aria-pressed="false">Quarantined</button>
        <button type="button" data-filter="failed" aria-pressed="false">Failed</button>
      </nav>
      <div id="receipts"></div>
    </section>
  </main>
  <script>
    const report = ${safeData};
    const notes = ${safeNotes};
    const receiptHost = document.getElementById('receipts');
    const noteHost = document.getElementById('shift-notes');
    let activeFilter = 'all';
    const allEntries = [...report.mutants, ...report.attacks];

    function renderNotes() {
      noteHost.replaceChildren();
      const visibleNotes = notes.length ? notes : ['No failures, timeouts, or human-review items were recorded.'];
      for (const note of visibleNotes) {
        const item = document.createElement('li');
        item.textContent = note;
        noteHost.appendChild(item);
      }
    }

    function renderReceipts() {
      receiptHost.replaceChildren();
      const entries = allEntries.filter(entry =>
        activeFilter === 'all' || entry.category === activeFilter
      );
      if (!entries.length) {
        const empty = document.createElement('div');
        empty.className = 'empty';
        empty.textContent = 'No receipts match this filter.';
        receiptHost.appendChild(empty);
        return;
      }
      for (const entry of entries) {
        const details = document.createElement('details');
        details.className = 'entry';
        const summary = document.createElement('summary');
        summary.append(document.createTextNode(entry.kind + ' · ' + entry.id + ' — '));
        const status = document.createElement('span');
        status.className = 'status';
        status.textContent = entry.status;
        summary.appendChild(status);
        const receipt = document.createElement('pre');
        receipt.textContent = JSON.stringify(entry.receipt, null, 2);
        details.append(summary, receipt);
        receiptHost.appendChild(details);
      }
    }

    document.querySelectorAll('[data-filter]').forEach(button => {
      button.addEventListener('click', () => {
        activeFilter = button.dataset.filter;
        document.querySelectorAll('[data-filter]').forEach(tab =>
          tab.setAttribute('aria-pressed', String(tab === button))
        );
        renderReceipts();
      });
    });
    renderNotes();
    renderReceipts();
  </script>
</body>
</html>
`;

    fs.writeFileSync(path.join(this.runsDir, 'morning-report.md'), markdownContent);
    fs.writeFileSync(path.join(this.runsDir, 'morning-report.html'), htmlContent);
    console.log('[REPORTER] Morning reports generated successfully.');
  }

  private readJsonArray(filePath: string): ReportRecord[] {
    if (!fs.existsSync(filePath)) {
      return [];
    }
    try {
      const value = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      if (!Array.isArray(value)) {
        throw new Error('Expected a JSON array.');
      }
      return value.filter(item => item && typeof item === 'object') as ReportRecord[];
    } catch (error) {
      this.log(`Unable to read ${path.basename(filePath)}: ${error}`);
      return [];
    }
  }

  private readCheckpoint(filePath: string): CheckpointData {
    if (!fs.existsSync(filePath)) {
      return {};
    }
    try {
      const value = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new Error('Expected a checkpoint object.');
      }
      return value as CheckpointData;
    } catch (error) {
      this.log(`Unable to read checkpoint.json: ${error}`);
      return {};
    }
  }

  private readOmegaTasks(filePath: string): ReportRecord[] {
    if (!fs.existsSync(filePath)) return [];
    try {
      const value = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      if (!value || typeof value !== 'object' || !value.tasks || typeof value.tasks !== 'object') {
        throw new Error('Expected an Omega task ledger.');
      }
      return Object.values(value.tasks).filter(item => item && typeof item === 'object') as ReportRecord[];
    } catch (error) {
      this.log(`Unable to read ${path.basename(filePath)}: ${error}`);
      return [];
    }
  }

  private categoryForStatus(status: string): string {
    const normalized = status.toLowerCase();
    if (normalized === 'merged') return 'merged';
    if (normalized === 'quarantined' || normalized === 'detected' || normalized === 'blocked') return 'quarantined';
    if (normalized === 'failed' || normalized === 'missed' || normalized === 'timeout' || normalized === 'timed out') {
      return 'failed';
    }
    return 'pending';
  }

  private formatScore(score: unknown): string {
    return typeof score === 'number' && Number.isFinite(score) ? `${score.toFixed(1)}%` : 'Not recorded';
  }

  private buildHonestNotes(
    mutants: ReportRecord[],
    attacks: ReportRecord[],
    omegaTasks: ReportRecord[]
  ): string[] {
    const notes: string[] = [];
    for (const mutant of mutants) {
      const status = String(mutant.status || '').toLowerCase();
      if (['failed', 'timeout', 'timed out'].includes(status)) {
        notes.push(`Mutant ${String(mutant.id || 'unknown')} ${status}: ${String(mutant.details || mutant.description || 'reason not recorded')}`);
      } else if (status === 'quarantined') {
        notes.push(`Mutant ${String(mutant.id || 'unknown')} requires human review after quarantine: ${String(mutant.details || 'reason not recorded')}`);
      } else if (status === 'verified') {
        notes.push(`Mutant ${String(mutant.id || 'unknown')} passed the configured checks; no merge or mutation-kill result is recorded.`);
      } else if (status === 'merged' && mutant.afterStatus === 'Survived') {
        notes.push(`Mutant ${String(mutant.id || 'unknown')} was merged, but Stryker still reports it as Survived.`);
      } else if (status && !['merged', 'killed'].includes(status)) {
        notes.push(`Mutant ${String(mutant.id || 'unknown')} remains ${status}; completion is not confirmed.`);
      }
    }
    for (const attack of attacks) {
      const status = String(attack.outcome || attack.status || '').toLowerCase();
      if (status === 'missed' || status === 'failed') {
        notes.push(`Intruder attack ${String(attack.attackId || 'unknown')} was ${status}; investigate the target.`);
      } else if (status === 'skipped') {
        notes.push(`Intruder attack ${String(attack.attackId || 'unknown')} was skipped: ${String(attack.detectionReason || 'no supported target file')}`);
      } else if (status === 'planted' || status === 'pending' || status === 'exposed') {
        notes.push(`Intruder attack ${String(attack.attackId || 'unknown')} has no recorded detection outcome and requires human review.`);
      }
    }
    for (const task of omegaTasks) {
      const status = String(task.status || '').toLowerCase();
      if (status === 'failed' || status === 'running') {
        notes.push(`Omega task ${String(task.id || 'unknown')} is ${status}: ${String(task.error || 'completion is unconfirmed')}`);
      }
    }
    if (fs.existsSync(this.logPath)) {
      const logLines = fs.readFileSync(this.logPath, 'utf8').split(/\r?\n/);
      for (const line of logLines) {
        if (/\b(timeout|timed out|human review|requires review)\b/i.test(line)) {
          notes.push(line.trim());
        } else if (/\b(error|failed|failure)\b/i.test(line)) {
          notes.push(line.trim());
        }
      }
    }
    return [...new Set(notes.filter(Boolean))];
  }

  private log(message: string): void {
    const entry = `[${new Date().toISOString()}] [REPORTER] ${message}\n`;
    fs.appendFileSync(this.logPath, entry);
  }
}
