import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { StateStore } from "../src/state.mjs";
import { Logger } from "../src/logger.mjs";
import { withRateLimitRetry } from "../src/rate-limit.mjs";
import { runIssueWorkflow, writeMorningReport } from "../src/agents.mjs";
import { runTick } from "../src/runner.mjs";

function makeTempDir() {
  return mkdtempSync(join(tmpdir(), "night-shift-test-"));
}

test("rate-limit / quota / billing error saves state, logs 'limit reached, waiting', backs off 2,5,15,30,30m, and retries same step", async () => {
  const dir = makeTempDir();
  try {
    const logger = new Logger({ runsDir: join(dir, "runs"), filename: "test.log" });
    let savedCount = 0;
    const sleeps = [];
    let attempts = 0;

    const result = await withRateLimitRetry(
      async () => {
        attempts += 1;
        if (attempts <= 5) {
          const err = new Error(attempts === 5 ? "billing quota exceeded" : "HTTP 429 rate limit");
          if (attempts < 5) err.status = 429;
          throw err;
        }
        return "ok";
      },
      {
        saveState: () => {
          savedCount += 1;
        },
        logger,
        sleep: async (ms) => {
          sleeps.push(ms / 60000);
        }
      }
    );

    assert.equal(result, "ok");
    assert.equal(attempts, 6);
    assert.equal(savedCount, 5);
    assert.deepEqual(sleeps, [2, 5, 15, 30, 30]);

    const logText = readFileSync(logger.logFile, "utf8");
    assert.match(logText, /limit reached, waiting/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("restart resumes from saved checkpoint without repeating finished work or opening a duplicate PR", async () => {
  const dir = makeTempDir();
  try {
    const stateFile = join(dir, "state.json");
    const logger = new Logger({ runsDir: join(dir, "runs"), filename: "resume.log" });
    const stateStore = new StateStore(stateFile);
    let state = stateStore.load();

    const calls = { prepare: 0, apply: 0, openPr: 0, tests: 0, merge: 0 };

    const deps = {
      sonar: {
        isIssueStillOpen: async () => true,
        waitForPrQualityGate: async () => ({ passed: true, status: "OK" })
      },
      gh: {
        pullMain: async () => {
          calls.prepare += 1;
        },
        createOrCheckoutBranch: async () => {},
        hasChanges: async () => true,
        commitAndPush: async () => {},
        openPr: async () => {
          calls.openPr += 1;
          return { prNumber: 42, prUrl: "https://github.com/vedchatvani07/night-shift-target/pull/42" };
        },
        runTests: async () => {
          calls.tests += 1;
          return true;
        },
        mergePr: async () => {
          calls.merge += 1;
        }
      },
      tirionRunner: async () => {
        calls.apply += 1;
      }
    };

    const config = {
      sonarUrl: "https://sonarcloud.io",
      sonarToken: "test-token",
      sonarProjectKey: "vedchatvani07_night-shift-target",
      targetRepo: dir,
      testCommand: "npm test"
    };
    const issue = { key: "AX-101", message: "Fix unused var", component: "src/app.js", line: 10 };

    // First run: let it run completely to get the checkpoint structure
    await runIssueWorkflow({ issue, config, stateStore, state, logger, sleep: async () => {}, deps });
    assert.equal(calls.prepare, 1);
    assert.equal(calls.apply, 1);
    assert.equal(calls.openPr, 1);
    assert.equal(calls.merge, 1);
    assert.equal(stateStore.load().issues["AX-101"].status, "fixed");

    // Get the actual saved checkpoint from the first run
    state = stateStore.load();
    const savedCheckpoint = state.checkpoints["AX-101"];
    assert.ok(savedCheckpoint, "Checkpoint should be saved after first run");
    
    // Now create a MID-WORKFLOW checkpoint (after fixer_pr, before verifier_check)
    // by modifying the saved checkpoint to simulate a crash before verifier_check
    const midWorkflowCheckpoint = { ...savedCheckpoint };
    midWorkflowCheckpoint.superstep = 3; // after fixer_pr
    midWorkflowCheckpoint.completedNodeIds = ["input", "fixer_prepare", "fixer_apply", "fixer_pr"];
    midWorkflowCheckpoint.scheduledNodeIds = ["input", "fixer_prepare", "fixer_apply", "fixer_pr"];
    midWorkflowCheckpoint.matchedEdgeIds = savedCheckpoint.matchedEdgeIds.filter(e => 
      !e.startsWith("verifier_check") && !e.startsWith("final")
    );
    midWorkflowCheckpoint.nextNodeIds = ["verifier_check"];
    midWorkflowCheckpoint.state = {
      ...savedCheckpoint.state,
      nodes: {
        input: {},
        fixer_prepare: savedCheckpoint.state.nodes.fixer_prepare,
        fixer_apply: savedCheckpoint.state.nodes.fixer_apply,
        fixer_pr: savedCheckpoint.state.nodes.fixer_pr
      },
      steps: savedCheckpoint.state.steps.filter(s => 
        ["input", "fixer_prepare", "fixer_apply", "fixer_pr"].includes(s.nodeId)
      )
    };
    
    stateStore.saveCheckpoint(state, "AX-101", midWorkflowCheckpoint);
    state.issues["AX-101"].status = "in_progress";
    stateStore.save(state);

    calls.prepare = 0;
    calls.apply = 0;
    calls.openPr = 0;
    calls.tests = 0;
    calls.merge = 0;

    // Resume from the mid-workflow checkpoint
    await runIssueWorkflow({ issue, config, stateStore, state, logger, sleep: async () => {}, deps });
    
    // On resume, only verifier_check should run (prepare, apply, pr should NOT run again)
    assert.equal(calls.prepare, 0, "prepare should not run again after resume");
    assert.equal(calls.apply, 0, "apply should not run again after resume");
    assert.equal(calls.openPr, 0, "openPr should not run again after resume");
    assert.equal(calls.tests, 1, "tests should run on resume");
    assert.equal(calls.merge, 1, "merge should run on resume");
    assert.equal(stateStore.load().issues["AX-101"].status, "fixed");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("empty queue logs and morning report lists fixed, failed, and needs_me", async () => {
  const dir = makeTempDir();
  try {
    const stateStore = new StateStore(join(dir, "state.json"));
    const logger = new Logger({ runsDir: join(dir, "runs"), filename: "empty.log" });
    const state = stateStore.load();

    const tickResult = await runTick({
      config: { sonarUrl: "https://sonarcloud.io", sonarToken: "t", sonarProjectKey: "k", targetRepo: dir },
      stateStore,
      state,
      logger,
      sleep: async () => {},
      deps: { sonar: { fetchOpenIssues: async () => [] } }
    });
    assert.equal(tickResult.action, "empty");

    stateStore.updateIssue(state, "ISS-1", { status: "fixed", prUrl: "https://github.com/org/repo/pull/1" });
    stateStore.updateIssue(state, "ISS-2", { status: "failed", lastError: "Tests failed" });
    stateStore.updateIssue(state, "ISS-3", { status: "needs_me", lastError: "Quality gate ERROR" });

    const reportPath = writeMorningReport({ state, runsDir: join(dir, "runs"), logger });
    const report = readFileSync(reportPath, "utf8");
    assert.match(report, /## Fixed \(1\)/);
    assert.match(report, /ISS-1/);
    assert.match(report, /## Failed \(1\)/);
    assert.match(report, /ISS-2/);
    assert.match(report, /## Needs Me \(1\)/);
    assert.match(report, /ISS-3/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a restart does not repeat a finished label or PR", async () => {
  const dir = makeTempDir();
  try {
    const stateFile = join(dir, "state.json");
    const stateStore = new StateStore(stateFile);
    const logger = new Logger({ runsDir: join(dir, "runs"), filename: "restart-no-repeat.log" });
    const state = stateStore.load();

    const config = {
      githubRepo: "test/repo",
      targetRepo: dir,
      testCommand: "npm test",
      sonarUrl: "https://sonarcloud.io",
      sonarToken: "tok",
      sonarProjectKey: "proj"
    };

    let triageLabelCalls = 0;
    let depsPrCalls = 0;
    let flakyPrCalls = 0;

    const deps = {
      listUnlabeledIssues: async () => [
        { number: 101, title: "Crash on startup", body: "Fix it", labels: [] }
      ],
      addIssueLabel: async () => {
        triageLabelCalls += 1;
      },
      classifyIssue: async () => "bug",
      getNpmOutdated: async () => ({
        "pkg-patch": { current: "1.0.0", wanted: "1.0.1", latest: "1.0.1" }
      }),
      installPackage: async () => {},
      gh: {
        pullMain: async () => {},
        createOrCheckoutBranch: async () => {},
        commitAndPush: async () => {},
        openPr: async (targetRepo, { branchName }) => {
          if (branchName.startsWith("deps/")) {
            depsPrCalls += 1;
            return { prNumber: 201, prUrl: "https://github.com/test/repo/pull/201" };
          }
          if (branchName.startsWith("flaky/")) {
            flakyPrCalls += 1;
            return { prNumber: 301, prUrl: "https://github.com/test/repo/pull/301" };
          }
          return { prNumber: 999, prUrl: "https://github.com/test/repo/pull/999" };
        },
        runTests: async () => true,
        runCmd: async () => ({ stdout: "", stderr: "" })
      },
      // First 5 runs on main: run 2 fails, runs 1, 3, 4, 5 pass (flaky test)
      // Then verification 5 runs: all 5 pass
      runTestRun: (() => {
        let callCount = 0;
        return async () => {
          callCount += 1;
          if (callCount === 2) {
            return { passed: false, failedTests: ["test-a"], stdout: "", stderr: "✖ test-a (5ms)" };
          }
          return { passed: true, failedTests: [], stdout: "", stderr: "" };
        };
      })(),
      fixFlakyTest: async () => {}
    };

    // First cycle run
    await runTick({ config, stateStore, state, logger, sleep: async () => {}, deps });

    assert.equal(triageLabelCalls, 1, "Triage should label the issue once");
    assert.equal(depsPrCalls, 1, "Deps should open PR once");
    assert.equal(flakyPrCalls, 1, "Flaky test should open PR once");

    // Second cycle run (simulating restart with new StateStore loaded from same state file)
    const storeAfterRestart = new StateStore(stateFile);
    const stateAfterRestart = storeAfterRestart.load();
    const logger2 = new Logger({ runsDir: join(dir, "runs"), filename: "restart-no-repeat-2.log" });

    await runTick({ config, stateStore: storeAfterRestart, state: stateAfterRestart, logger: logger2, sleep: async () => {}, deps });

    assert.equal(triageLabelCalls, 1, "Triage should not repeat finished label after restart");
    assert.equal(depsPrCalls, 1, "Deps should not repeat finished PR after restart");
    assert.equal(flakyPrCalls, 1, "Flaky test should not repeat finished PR after restart");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a flaky test is only reported when runs disagree", async () => {
  const dir = makeTempDir();
  try {
    const stateFile = join(dir, "state.json");
    const stateStore = new StateStore(stateFile);
    const logger = new Logger({ runsDir: join(dir, "runs"), filename: "flaky.log" });
    const state = stateStore.load();

    const config = {
      githubRepo: "test/repo",
      targetRepo: dir,
      testCommand: "npm test"
    };

    // Case 1: All 5 runs pass (no flaky tests)
    let openedPrs = 0;
    let gh = {
      pullMain: async () => {},
      createOrCheckoutBranch: async () => {},
      commitAndPush: async () => {},
      openPr: async () => {
        openedPrs += 1;
        return { prNumber: 1, prUrl: "url" };
      },
      runCmd: async () => ({ stdout: "", stderr: "" })
    };

    await runTick({
      config,
      stateStore,
      state,
      logger,
      sleep: async () => {},
      deps: {
        gh,
        runTestRun: async () => ({ passed: true, failedTests: [], stdout: "", stderr: "" }),
        getNpmOutdated: async () => ({}),
        listUnlabeledIssues: async () => [],
        sonar: { fetchOpenIssues: async () => [] }
      }
    });

    assert.equal(openedPrs, 0, "No PR should be opened when all runs pass");
    let logText = readFileSync(logger.logFile, "utf8");
    assert.match(logText, /no flaky tests found/);

    // Case 2: All 5 runs fail (consistent failure, not flaky - runs do not disagree!)
    openedPrs = 0;
    const loggerFail = new Logger({ runsDir: join(dir, "runs"), filename: "flaky-all-fail.log" });
    await runTick({
      config,
      stateStore,
      state,
      logger: loggerFail,
      sleep: async () => {},
      deps: {
        gh,
        runTestRun: async () => ({ passed: false, failedTests: ["consistently-broken"], stdout: "", stderr: "✖ consistently-broken" }),
        getNpmOutdated: async () => ({}),
        listUnlabeledIssues: async () => [],
        sonar: { fetchOpenIssues: async () => [] }
      }
    });

    assert.equal(openedPrs, 0, "No PR should be opened when all runs fail consistently");
    let logTextFail = readFileSync(loggerFail.logFile, "utf8");
    assert.match(logTextFail, /no flaky tests found/);

    // Case 3: Runs disagree (e.g. 1 fail, 4 passes) -> reported as flaky!
    openedPrs = 0;
    const loggerDisagree = new Logger({ runsDir: join(dir, "runs"), filename: "flaky-disagree.log" });
    let runCount = 0;
    await runTick({
      config,
      stateStore,
      state,
      logger: loggerDisagree,
      sleep: async () => {},
      deps: {
        gh,
        runTestRun: async () => {
          runCount += 1;
          if (runCount === 3) {
            return { passed: false, failedTests: ["intermittent-test"], stdout: "", stderr: "✖ intermittent-test" };
          }
          return { passed: true, failedTests: [], stdout: "", stderr: "" };
        },
        fixFlakyTest: async () => {},
        getNpmOutdated: async () => ({}),
        listUnlabeledIssues: async () => [],
        sonar: { fetchOpenIssues: async () => [] }
      }
    });

    assert.equal(openedPrs, 1, "PR should be opened when runs disagree and fix passes verification");
    let logTextDisagree = readFileSync(loggerDisagree.logFile, "utf8");
    assert.match(logTextDisagree, /recorded flaky test "intermittent-test"/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a patch update with failing tests opens no PR", async () => {
  const dir = makeTempDir();
  try {
    const stateFile = join(dir, "state.json");
    const stateStore = new StateStore(stateFile);
    const logger = new Logger({ runsDir: join(dir, "runs"), filename: "deps-fail.log" });
    const state = stateStore.load();

    const config = {
      githubRepo: "test/repo",
      targetRepo: dir,
      testCommand: "npm test"
    };

    let prOpened = false;

    await runTick({
      config,
      stateStore,
      state,
      logger,
      sleep: async () => {},
      deps: {
        listUnlabeledIssues: async () => [],
        getNpmOutdated: async () => ({
          "failing-pkg": { current: "1.2.0", wanted: "1.2.1", latest: "1.2.1" }
        }),
        installPackage: async () => {},
        gh: {
          pullMain: async () => {},
          createOrCheckoutBranch: async () => {},
          commitAndPush: async () => {},
          openPr: async () => {
            prOpened = true;
            return { prNumber: 99, prUrl: "url" };
          },
          runTests: async () => false, // Tests fail!
          runCmd: async () => ({ stdout: "", stderr: "" })
        },
        runTestRun: async () => ({ passed: true, failedTests: [], stdout: "", stderr: "" }),
        sonar: { fetchOpenIssues: async () => [] }
      }
    });

    assert.equal(prOpened, false, "Patch update with failing tests must open no PR");
    const savedState = stateStore.load();
    assert.equal(savedState.jobs.deps.processed["failing-pkg@1.2.1"].status, "tests_failed");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the report lists every job", async () => {
  const dir = makeTempDir();
  try {
    const stateFile = join(dir, "state.json");
    const stateStore = new StateStore(stateFile);
    const logger = new Logger({ runsDir: join(dir, "runs"), filename: "report-all-jobs.log" });
    const state = stateStore.load();

    const config = {
      githubRepo: "test/repo",
      targetRepo: dir,
      testCommand: "npm test"
    };

    await runTick({
      config,
      stateStore,
      state,
      logger,
      sleep: async () => {},
      deps: {
        listUnlabeledIssues: async () => [
          { number: 42, title: "Docs typo in README", body: "Please fix", labels: [] }
        ],
        addIssueLabel: async () => {},
        classifyIssue: async () => "docs",
        getNpmOutdated: async () => ({
          "safe-pkg": { current: "2.0.0", wanted: "2.0.1", latest: "2.0.1" }
        }),
        installPackage: async () => {},
        gh: {
          pullMain: async () => {},
          createOrCheckoutBranch: async () => {},
          commitAndPush: async () => {},
          openPr: async () => ({ prNumber: 501, prUrl: "https://github.com/test/repo/pull/501" }),
          runTests: async () => true,
          runCmd: async () => ({ stdout: "", stderr: "" })
        },
        runTestRun: async () => ({ passed: true, failedTests: [], stdout: "", stderr: "" }),
        sonar: { fetchOpenIssues: async () => [] }
      }
    });

    const reportPath = join(dir, "runs", `morning-report-${new Date().toISOString().slice(0, 10)}.md`);
    assert.ok(existsSync(reportPath), "Morning report must exist");
    const content = readFileSync(reportPath, "utf8");

    // Every job must be listed
    assert.match(content, /## 1\. Triage/);
    assert.match(content, /## 2\. Deps/);
    assert.match(content, /## 3\. Flaky test/);
    assert.match(content, /## 4\. SonarQube/);
    assert.match(content, /## 5\. Report/);

    // Each job must have the required sections
    for (const jobName of ["1. Triage", "2. Deps", "3. Flaky test", "4. SonarQube", "5. Report"]) {
      const jobRegex = new RegExp(`## ${jobName}[\\s\\S]*?### What it did[\\s\\S]*?### PR Links[\\s\\S]*?### What was skipped and why[\\s\\S]*?### What needs my attention`);
      assert.match(content, jobRegex, `Job "${jobName}" must contain all required sections`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
