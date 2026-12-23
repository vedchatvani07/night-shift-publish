import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export function defaultState() {
  return {
    startedAt: new Date().toISOString(),
    lastRunAt: null,
    issues: {},
    checkpoints: {},
    jobs: {
      triage: {
        labeledIssues: {},
        whatItDid: "No unlabeled issues found.",
        prLinks: [],
        skipped: "None",
        attention: "None",
        lastCompletedStep: null
      },
      deps: {
        processed: {},
        whatItDid: "No patch updates found.",
        prLinks: [],
        skipped: "None",
        attention: "None",
        lastCompletedStep: null
      },
      flakyTest: {
        processed: {},
        whatItDid: "No flaky tests found.",
        prLinks: [],
        skipped: "no flaky tests found",
        attention: "None",
        lastCompletedStep: null
      },
      sonar: {
        whatItDid: "No unfinished SonarQube issues.",
        prLinks: [],
        skipped: "None",
        attention: "None",
        lastCompletedStep: null
      },
      report: {
        whatItDid: "Report generated.",
        prLinks: [],
        skipped: "None",
        attention: "None",
        lastCompletedStep: null
      }
    }
  };
}

export class StateStore {
  constructor(stateFile = join("state", "night-shift-state.json")) {
    this.stateFile = stateFile;
    mkdirSync(dirname(this.stateFile), { recursive: true });
  }

  load() {
    if (!existsSync(this.stateFile)) {
      return defaultState();
    }
    const raw = readFileSync(this.stateFile, "utf8");
    const parsed = JSON.parse(raw);
    const def = defaultState();
    return {
      ...def,
      ...parsed,
      issues: parsed.issues ?? {},
      checkpoints: parsed.checkpoints ?? {},
      jobs: {
        ...def.jobs,
        ...(parsed.jobs ?? {}),
        triage: { ...def.jobs.triage, ...(parsed.jobs?.triage ?? {}) },
        deps: { ...def.jobs.deps, ...(parsed.jobs?.deps ?? {}) },
        flakyTest: { ...def.jobs.flakyTest, ...(parsed.jobs?.flakyTest ?? {}) },
        sonar: { ...def.jobs.sonar, ...(parsed.jobs?.sonar ?? {}) },
        report: { ...def.jobs.report, ...(parsed.jobs?.report ?? {}) }
      }
    };
  }

  save(state) {
    mkdirSync(dirname(this.stateFile), { recursive: true });
    const tmp = `${this.stateFile}.tmp`;
    writeFileSync(tmp, JSON.stringify(state, null, 2), "utf8");
    renameSync(tmp, this.stateFile);
  }

  updateIssue(state, issueKey, patch) {
    const existing = state.issues[issueKey] ?? {
      issueKey,
      status: "pending",
      currentStep: null,
      branch: null,
      prNumber: null,
      prUrl: null,
      lastError: null
    };
    state.issues[issueKey] = {
      ...existing,
      ...patch,
      updatedAt: new Date().toISOString()
    };
    this.save(state);
    return state.issues[issueKey];
  }

  saveCheckpoint(state, issueKey, checkpoint) {
    state.checkpoints[issueKey] = checkpoint;
    this.save(state);
  }

  clearCheckpoint(state, issueKey) {
    delete state.checkpoints[issueKey];
    this.save(state);
  }

  isIssueFinished(state, issueKey) {
    const rec = state.issues[issueKey];
    if (!rec) return false;
    return rec.status === "fixed" || rec.status === "failed" || rec.status === "needs_me";
  }

  saveJobStep(state, jobName, stepName, data = {}) {
    if (!state.jobs) state.jobs = defaultState().jobs;
    if (!state.jobs[jobName]) state.jobs[jobName] = defaultState().jobs[jobName] ?? {};
    state.jobs[jobName].lastCompletedStep = {
      step: stepName,
      ...data,
      completedAt: new Date().toISOString()
    };
    this.save(state);
    return state.jobs[jobName].lastCompletedStep;
  }

  recordTriageLabel(state, issueNumber, { label, title }) {
    if (!state.jobs) state.jobs = defaultState().jobs;
    if (!state.jobs.triage.labeledIssues) state.jobs.triage.labeledIssues = {};
    state.jobs.triage.labeledIssues[issueNumber] = {
      label,
      title,
      labeledAt: new Date().toISOString()
    };
    this.saveJobStep(state, "triage", "issue_labeled", { issueNumber, label });
  }

  isTriageIssueLabeled(state, issueNumber) {
    return Boolean(state.jobs?.triage?.labeledIssues?.[issueNumber]);
  }

  recordDepProcessed(state, pkgKey, record) {
    if (!state.jobs) state.jobs = defaultState().jobs;
    if (!state.jobs.deps.processed) state.jobs.deps.processed = {};
    state.jobs.deps.processed[pkgKey] = {
      ...record,
      processedAt: new Date().toISOString()
    };
    this.saveJobStep(state, "deps", "dep_processed", { pkgKey, status: record.status });
  }

  isDepProcessed(state, pkgKey) {
    return Boolean(state.jobs?.deps?.processed?.[pkgKey]);
  }

  recordFlakyTestProcessed(state, testName, record) {
    if (!state.jobs) state.jobs = defaultState().jobs;
    if (!state.jobs.flakyTest.processed) state.jobs.flakyTest.processed = {};
    state.jobs.flakyTest.processed[testName] = {
      ...record,
      processedAt: new Date().toISOString()
    };
    this.saveJobStep(state, "flakyTest", "test_processed", { testName, status: record.status });
  }

  isFlakyTestProcessed(state, testName) {
    return Boolean(state.jobs?.flakyTest?.processed?.[testName]);
  }
}
