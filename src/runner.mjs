import { fetchOpenIssues } from "./sonarqube.mjs";
import { withRateLimitRetry } from "./rate-limit.mjs";
import { runIssueWorkflow, writeMorningReport } from "./agents.mjs";
import {
  pullMain,
  createOrCheckoutBranch,
  commitAndPush,
  openPr,
  runTests,
  runCmd,
  listUnlabeledIssues,
  addIssueLabel,
  getNpmOutdated,
  installPackage,
  isPatchUpdate,
  runTestRun
} from "./github.mjs";

export const DEFAULT_SHIFT_DURATION_MS = 7 * 60 * 60 * 1000; // 7 hours
export const DEFAULT_ISSUE_INTERVAL_MS = 20 * 60 * 1000; // 20 minutes

export function classifyIssueHeuristic(title = "", body = "") {
  const text = `${title} ${body}`.toLowerCase();
  if (/\b(bug|error|fail|failing|crash|broken|fault|exception|regression|fix|fixed)\b/.test(text)) {
    return "bug";
  }
  if (/\b(doc|docs|documentation|readme|typo|guide|tutorial|example|comment)\b/.test(text)) {
    return "docs";
  }
  if (/\b(enhancement|feature|feat|improve|improvement|add|support|request|optimize|proposal|new)\b/.test(text)) {
    return "enhancement";
  }
  if (/\b(question|why|how|what|where|help|clarify|confused|\?)\b/.test(text)) {
    return "question";
  }
  return "question";
}

export async function classifyIssue({ issue, config, stateStore, state, logger, sleep, deps = {} }) {
  if (deps.classifyIssue) {
    return withRateLimitRetry(() => deps.classifyIssue({ title: issue.title, body: issue.body }), {
      saveState: () => stateStore.save(state),
      logger,
      sleep
    });
  }

  if (config.modelProvider) {
    return withRateLimitRetry(
      async () => {
        const prompt = [
          "Classify the following issue into exactly one of: bug, docs, enhancement, question.",
          `Title: ${issue.title}`,
          `Body: ${issue.body ?? ""}`,
          "Respond with ONLY one word: bug, docs, enhancement, or question."
        ].join("\n");
        const res = await config.modelProvider.chat([{ role: "user", content: prompt }]);
        const text = (res?.message?.content ?? res ?? "").toLowerCase();
        for (const candidate of ["bug", "docs", "enhancement", "question"]) {
          if (text.includes(candidate)) return candidate;
        }
        return classifyIssueHeuristic(issue.title, issue.body);
      },
      { saveState: () => stateStore.save(state), logger, sleep }
    );
  }

  return classifyIssueHeuristic(issue.title, issue.body);
}

// 1. Triage Job
export async function runTriageJob({ config, stateStore, state, logger, sleep, deps = {} }) {
  logger.info("job started", { job: "triage", reason: "Listing open issues with no labels" });
  try {
    const listIssues = deps.listUnlabeledIssues ?? listUnlabeledIssues;
    const addLabel = deps.addIssueLabel ?? addIssueLabel;

    if (!config.githubRepo && !deps.listUnlabeledIssues) {
      logger.info("skipped", { job: "triage", reason: "No GITHUB_REPO configured" });
      state.jobs.triage.skipped = "No GITHUB_REPO configured";
      stateStore.saveJobStep(state, "triage", "job_finished", { reason: "No GITHUB_REPO configured" });
      logger.info("job finished", { job: "triage", reason: "No GITHUB_REPO configured" });
      return;
    }

    const issues = await listIssues(config.githubRepo);
    if (!issues || issues.length === 0) {
      logger.info("skipped", { job: "triage", reason: "No unlabeled open issues found" });
      state.jobs.triage.skipped = "No unlabeled open issues found";
      state.jobs.triage.whatItDid = "Checked open issues; none were unlabeled.";
      stateStore.saveJobStep(state, "triage", "job_finished", { reason: "No unlabeled issues" });
      logger.info("job finished", { job: "triage", reason: "No unlabeled open issues found" });
      return;
    }

    let labeledCount = 0;
    const labeledList = [];

    for (const issue of issues) {
      if (stateStore.isTriageIssueLabeled(state, issue.number)) {
        logger.info(`Triage: issue #${issue.number} already labeled, skipping`);
        continue;
      }

      logger.info(`Triage: classifying issue #${issue.number}: "${issue.title}"`);
      const label = await classifyIssue({ issue, config, stateStore, state, logger, sleep, deps });
      await addLabel(config.githubRepo, issue.number, label);
      logger.info(`Triage: labeled issue #${issue.number} as "${label}"`, { issueNumber: issue.number, label });
      stateStore.recordTriageLabel(state, issue.number, { label, title: issue.title });
      labeledCount++;
      labeledList.push(`#${issue.number} (${label})`);
    }

    state.jobs.triage.whatItDid = labeledCount > 0
      ? `Labeled ${labeledCount} issue(s): ${labeledList.join(", ")}.`
      : "Checked open issues; all already labeled.";
    state.jobs.triage.prLinks = [];
    state.jobs.triage.skipped = "None";
    state.jobs.triage.attention = "None";
    stateStore.saveJobStep(state, "triage", "job_finished", { labeledCount });
    logger.info("job finished", { job: "triage", reason: `Labeled ${labeledCount} issue(s)` });
  } catch (err) {
    logger.error("failed", { job: "triage", reason: err.message });
    state.jobs.triage.attention = `Job failed: ${err.message}`;
    stateStore.saveJobStep(state, "triage", "job_failed", { error: err.message });
    throw err;
  }
}

// 2. Deps Job
export async function runDepsJob({ config, stateStore, state, logger, sleep, deps = {} }) {
  logger.info("job started", { job: "deps", reason: "Checking for patch-level dependencies updates" });
  try {
    const gh = deps.gh ?? {
      pullMain,
      createOrCheckoutBranch,
      commitAndPush,
      openPr,
      runTests,
      runCmd
    };
    const getOutdated = deps.getNpmOutdated ?? getNpmOutdated;
    const install = deps.installPackage ?? installPackage;

    if (!config.targetRepo && !deps.getNpmOutdated) {
      logger.info("skipped", { job: "deps", reason: "No targetRepo configured" });
      state.jobs.deps.skipped = "No targetRepo configured";
      stateStore.saveJobStep(state, "deps", "job_finished", { reason: "No targetRepo configured" });
      logger.info("job finished", { job: "deps", reason: "No targetRepo configured" });
      return;
    }

    const outdated = await getOutdated(config.targetRepo);
    const patchUpdates = [];
    for (const [pkg, info] of Object.entries(outdated ?? {})) {
      const current = info.current;
      const target = info.wanted || info.latest;
      if (isPatchUpdate(current, target)) {
        patchUpdates.push({ pkg, current, target });
      }
    }

    if (patchUpdates.length === 0) {
      logger.info("skipped", { job: "deps", reason: "No patch-level updates found" });
      state.jobs.deps.skipped = "No patch-level updates found";
      state.jobs.deps.whatItDid = "Ran npm outdated; no patch-level updates found.";
      stateStore.saveJobStep(state, "deps", "job_finished", { reason: "No patch-level updates found" });
      logger.info("job finished", { job: "deps", reason: "No patch-level updates found" });
      return;
    }

    const prLinks = [];
    const attention = [];

    for (const { pkg, current, target: version } of patchUpdates) {
      const pkgKey = `${pkg}@${version}`;
      if (stateStore.isDepProcessed(state, pkgKey)) {
        logger.info(`Deps: ${pkgKey} already processed, skipping`);
        const prev = state.jobs.deps.processed[pkgKey];
        if (prev?.prUrl) prLinks.push(prev.prUrl);
        continue;
      }

      logger.info(`Deps: processing patch update for ${pkgKey}`);
      const safePkg = pkg.replace(/[^a-zA-Z0-9._-]/g, "-").replace(/-+/g, "-");
      const branchName = `deps/${safePkg}-${version}`;

      await gh.pullMain?.(config.targetRepo).catch(() => {});
      await gh.createOrCheckoutBranch(config.targetRepo, branchName);
      stateStore.saveJobStep(state, "deps", "branch_created", { pkg, version, branchName });

      await install(config.targetRepo, pkg, version);
      stateStore.saveJobStep(state, "deps", "package_installed", { pkg, version, branchName });

      let testsPassed = false;
      try {
        testsPassed = await gh.runTests(config.targetRepo, config.testCommand);
      } catch (err) {
        logger.warn(`Deps: tests threw error for ${pkgKey}: ${err.message}`);
        testsPassed = false;
      }

      if (testsPassed) {
        logger.info(`Deps: tests passed for ${pkgKey}, committing and opening PR`);
        await gh.commitAndPush(config.targetRepo, branchName, `chore(deps): update ${pkg} to ${version}`);
        const pr = await gh.openPr(config.targetRepo, {
          title: `chore(deps): update ${pkg} to ${version}`,
          body: `Automated patch update of \`${pkg}\` to \`${version}\`.\nTests passed.`,
          branchName
        });
        stateStore.recordDepProcessed(state, pkgKey, {
          status: "pr_opened",
          prNumber: pr.prNumber,
          prUrl: pr.prUrl,
          branch: branchName
        });
        if (pr.prUrl) prLinks.push(pr.prUrl);
        logger.info(`Deps: opened PR #${pr.prNumber} (${pr.prUrl}) for ${pkgKey}`);
      } else {
        logger.warn(`Deps: tests failed for ${pkgKey}, skipping PR`);
        stateStore.recordDepProcessed(state, pkgKey, {
          status: "tests_failed",
          reason: "Tests failed"
        });
        attention.push(`Tests failed for patch update ${pkgKey}; manual update required.`);
      }

      await gh.runCmd?.("git", ["checkout", "main"], { cwd: config.targetRepo }).catch(() => {});
      await gh.runCmd?.("git", ["checkout", "--", "."], { cwd: config.targetRepo }).catch(() => {});
    }

    state.jobs.deps.whatItDid = `Processed ${patchUpdates.length} patch update(s); opened ${prLinks.length} PR(s).`;
    state.jobs.deps.prLinks = prLinks;
    state.jobs.deps.skipped = "None";
    state.jobs.deps.attention = attention.length > 0 ? attention.join("\n") : "None";
    stateStore.saveJobStep(state, "deps", "job_finished", { patchCount: patchUpdates.length, prCount: prLinks.length });
    logger.info("job finished", { job: "deps", reason: `Processed ${patchUpdates.length} update(s)` });
  } catch (err) {
    logger.error("failed", { job: "deps", reason: err.message });
    state.jobs.deps.attention = `Job failed: ${err.message}`;
    stateStore.saveJobStep(state, "deps", "job_failed", { error: err.message });
    throw err;
  }
}

// 3. Flaky test Job
export async function runFlakyTestJob({ config, stateStore, state, logger, sleep, deps = {} }) {
  logger.info("job started", { job: "flakyTest", reason: "Running 5 test suite passes to detect flaky tests" });
  try {
    const gh = deps.gh ?? {
      pullMain,
      createOrCheckoutBranch,
      commitAndPush,
      openPr,
      runCmd
    };
    const testRun = deps.runTestRun ?? runTestRun;
    const tirionRunner =
      deps.tirionRunner ??
      (async (prompt, cwd) => gh.runCmd("tirion", ["--access", "workspace", "--prompt", prompt], { cwd }));

    if (!config.targetRepo && !deps.runTestRun) {
      logger.info("skipped", { job: "flakyTest", reason: "No targetRepo configured" });
      state.jobs.flakyTest.skipped = "No targetRepo configured";
      stateStore.saveJobStep(state, "flakyTest", "job_finished", { reason: "No targetRepo configured" });
      logger.info("job finished", { job: "flakyTest", reason: "No targetRepo configured" });
      return;
    }

    await gh.pullMain?.(config.targetRepo).catch(() => {});

    // Run npm test 5 times on main
    const runs = [];
    const testFailCounts = new Map();
    let suiteFailCount = 0;

    for (let i = 0; i < 5; i++) {
      logger.info(`Flaky test: running test suite pass ${i + 1}/5`);
      const r = await testRun(config.targetRepo, config.testCommand);
      runs.push(r);
      if (!r.passed) {
        suiteFailCount++;
        if (r.failedTests && r.failedTests.length > 0) {
          for (const t of r.failedTests) {
            testFailCounts.set(t, (testFailCounts.get(t) ?? 0) + 1);
          }
        }
      }
    }

    // A flaky test is only reported when runs disagree (count > 0 && count < 5)
    const flakyTests = [];
    for (const [testName, count] of testFailCounts.entries()) {
      if (count > 0 && count < 5) {
        flakyTests.push({ testName, count });
      }
    }

    if (flakyTests.length === 0 && suiteFailCount > 0 && suiteFailCount < 5 && testFailCounts.size === 0) {
      flakyTests.push({ testName: "test-suite", count: suiteFailCount });
    }

    if (flakyTests.length === 0) {
      logger.info("no flaky tests found");
      logger.info("skipped", { job: "flakyTest", reason: "no flaky tests found" });
      state.jobs.flakyTest.skipped = "no flaky tests found";
      state.jobs.flakyTest.whatItDid = "Ran npm test 5 times on main; no flaky tests found.";
      stateStore.saveJobStep(state, "flakyTest", "job_finished", { reason: "no flaky tests found" });
      logger.info("job finished", { job: "flakyTest", reason: "no flaky tests found" });
      return;
    }

    const prLinks = [];
    const attention = [];

    for (const { testName, count } of flakyTests) {
      logger.info(`Flaky test: recorded flaky test "${testName}" (failed ${count}/5 runs)`, { testName, count });
      stateStore.saveJobStep(state, "flakyTest", "test_detected", { testName, count });

      if (stateStore.isFlakyTestProcessed(state, testName)) {
        const prev = state.jobs.flakyTest.processed[testName];
        if (prev?.status === "pr_opened") {
          logger.info(`Flaky test: ${testName} already has PR opened, skipping`);
          if (prev.prUrl) prLinks.push(prev.prUrl);
          continue;
        }
      }

      const safeName = testName.replace(/[^a-zA-Z0-9._-]/g, "-").replace(/-+/g, "-");
      const branchName = `flaky/${safeName}`;

      await gh.pullMain?.(config.targetRepo).catch(() => {});
      await gh.createOrCheckoutBranch(config.targetRepo, branchName);
      stateStore.saveJobStep(state, "flakyTest", "branch_created", { testName, branchName });

      // Fix it on branch flaky/<test-name> with rate limit retry
      await withRateLimitRetry(
        async () => {
          logger.info(`Flaky test: fixing ${testName} on branch ${branchName}`);
          if (deps.fixFlakyTest) {
            await deps.fixFlakyTest({ testName, branchName, targetRepo: config.targetRepo });
          } else {
            const prompt = `Fix flaky test "${testName}". Make the minimal change required so it passes reliably, and stop right after the edit.`;
            await tirionRunner(prompt, config.targetRepo);
          }
        },
        { saveState: () => stateStore.save(state), logger, sleep }
      );
      stateStore.saveJobStep(state, "flakyTest", "fix_applied", { testName, branchName });

      // Run the suite 5 times again
      let allPassed = true;
      for (let j = 0; j < 5; j++) {
        logger.info(`Flaky test: verifying fix for ${testName} (pass ${j + 1}/5)`);
        const vRun = await testRun(config.targetRepo, config.testCommand);
        if (!vRun.passed) {
          allPassed = false;
          logger.warn(`Flaky test: verification failed on pass ${j + 1}/5 for ${testName}`);
          break;
        }
      }

      if (allPassed) {
        logger.info(`Flaky test: fix passed 5/5 runs, opening PR for ${testName}`);
        await gh.commitAndPush(config.targetRepo, branchName, `fix(test): resolve flaky test ${testName}`);
        const pr = await gh.openPr(config.targetRepo, {
          title: `fix(test): resolve flaky test ${testName}`,
          body: `Automated fix for flaky test \`${testName}\`.\nVerified 5/5 passes.`,
          branchName
        });
        stateStore.recordFlakyTestProcessed(state, testName, {
          status: "pr_opened",
          prNumber: pr.prNumber,
          prUrl: pr.prUrl,
          branch: branchName
        });
        if (pr.prUrl) prLinks.push(pr.prUrl);
        logger.info(`Flaky test: opened PR #${pr.prNumber} (${pr.prUrl}) for ${testName}`);
      } else {
        logger.warn(`Flaky test: fix did not pass 5/5 runs for ${testName}, skipping PR`);
        stateStore.recordFlakyTestProcessed(state, testName, {
          status: "failed_verification",
          reason: "Did not pass 5/5 runs"
        });
        attention.push(`Flaky test "${testName}" fix did not pass 5/5 verification runs.`);
      }

      await gh.runCmd?.("git", ["checkout", "main"], { cwd: config.targetRepo }).catch(() => {});
      await gh.runCmd?.("git", ["checkout", "--", "."], { cwd: config.targetRepo }).catch(() => {});
    }

    state.jobs.flakyTest.whatItDid = `Found ${flakyTests.length} flaky test(s); opened ${prLinks.length} PR(s).`;
    state.jobs.flakyTest.prLinks = prLinks;
    state.jobs.flakyTest.skipped = "None";
    state.jobs.flakyTest.attention = attention.length > 0 ? attention.join("\n") : "None";
    stateStore.saveJobStep(state, "flakyTest", "job_finished", { flakyCount: flakyTests.length, prCount: prLinks.length });
    logger.info("job finished", { job: "flakyTest", reason: `Processed ${flakyTests.length} flaky test(s)` });
  } catch (err) {
    logger.error("failed", { job: "flakyTest", reason: err.message });
    state.jobs.flakyTest.attention = `Job failed: ${err.message}`;
    stateStore.saveJobStep(state, "flakyTest", "job_failed", { error: err.message });
    throw err;
  }
}

// 4. SonarQube Job (unchanged flow)
export async function runSonarQubeJob({ config, stateStore, state, logger, sleep, deps = {} }) {
  logger.info("job started", { job: "sonarqube", reason: "Checking SonarQube Cloud for open issues" });
  try {
    const sonarFetch = deps.sonar?.fetchOpenIssues ?? fetchOpenIssues;

    // 1. Resume any in-progress issue first
    const inProgress = Object.values(state.issues).find((i) => i.status === "in_progress");
    if (inProgress) {
      logger.info(`Resuming in-progress issue ${inProgress.issueKey}`);
      await runIssueWorkflow({
        issue: { key: inProgress.issueKey, message: inProgress.message ?? "", component: inProgress.component ?? "", line: inProgress.line ?? 0 },
        config,
        stateStore,
        state,
        logger,
        sleep,
        deps
      });
      stateStore.saveJobStep(state, "sonar", "job_finished", { action: "resumed", issueKey: inProgress.issueKey });
      logger.info("job finished", { job: "sonarqube", reason: `Resumed issue ${inProgress.issueKey}` });
      return { action: "resumed", issueKey: inProgress.issueKey };
    }

    // 2. Scout: read open issues from SonarQube Cloud API
    logger.info("Scout: checking SonarQube Cloud for open issues");
    const issues = await withRateLimitRetry(
      () =>
        sonarFetch({
          baseUrl: config.sonarUrl,
          token: config.sonarToken,
          projectKey: config.sonarProjectKey
        }),
      { saveState: () => stateStore.save(state), logger, sleep }
    );

    const nextIssue = issues.find((issue) => !stateStore.isIssueFinished(state, issue.key));
    if (!nextIssue) {
      logger.info("Scout: queue is empty (no unfinished open issues). Waiting for next interval.");
      logger.info("skipped", { job: "sonarqube", reason: "queue is empty (no unfinished open issues)" });
      logger.info("job finished", { job: "sonarqube", reason: "queue is empty" });
      stateStore.saveJobStep(state, "sonar", "job_finished", { action: "empty" });
      return { action: "empty" };
    }

    logger.info(`Scout: picked issue ${nextIssue.key}`, { component: nextIssue.component, line: nextIssue.line });
    await runIssueWorkflow({ issue: nextIssue, config, stateStore, state, logger, sleep, deps });
    stateStore.saveJobStep(state, "sonar", "job_finished", { action: "processed", issueKey: nextIssue.key });
    logger.info("job finished", { job: "sonarqube", reason: `Processed issue ${nextIssue.key}` });
    return { action: "processed", issueKey: nextIssue.key };
  } catch (err) {
    logger.error("failed", { job: "sonarqube", reason: err.message });
    stateStore.saveJobStep(state, "sonar", "job_failed", { error: err.message });
    throw err;
  }
}

// 5. Report Job
export async function runReportJob({ state, logger }) {
  logger.info("job started", { job: "report", reason: "Generating morning report" });
  try {
    const reportPath = writeMorningReport({ state, runsDir: logger.runsDir, logger });
    if (state.jobs?.report) {
      state.jobs.report.whatItDid = `Generated morning report at ${reportPath}.`;
      state.jobs.report.prLinks = [];
      state.jobs.report.skipped = "None";
      state.jobs.report.attention = "None";
    }
    logger.info("job finished", { job: "report", reason: `Report written to ${reportPath}` });
    return { reportPath };
  } catch (err) {
    logger.error("failed", { job: "report", reason: err.message });
    throw err;
  }
}

export async function runTick({ config, stateStore, state, logger, sleep, deps = {} }) {
  state.lastRunAt = new Date().toISOString();
  stateStore.save(state);

  // Job 1: Triage
  try {
    await runTriageJob({ config, stateStore, state, logger, sleep, deps });
  } catch (err) {
    logger.error("failed", { job: "triage", reason: err.message });
  }

  // Job 2: Deps
  try {
    await runDepsJob({ config, stateStore, state, logger, sleep, deps });
  } catch (err) {
    logger.error("failed", { job: "deps", reason: err.message });
  }

  // Job 3: Flaky test
  try {
    await runFlakyTestJob({ config, stateStore, state, logger, sleep, deps });
  } catch (err) {
    logger.error("failed", { job: "flakyTest", reason: err.message });
  }

  // Job 4: SonarQube (unchanged issue workflow)
  let sonarResult = { action: "empty" };
  try {
    sonarResult = await runSonarQubeJob({ config, stateStore, state, logger, sleep, deps });
  } catch (err) {
    logger.error("failed", { job: "sonarqube", reason: err.message });
  }

  // Job 5: Report (at end of each cycle)
  try {
    await runReportJob({ state, logger });
  } catch (err) {
    logger.error("failed", { job: "report", reason: err.message });
  }

  return sonarResult;
}

export async function runNightShift({
  config,
  stateStore,
  logger,
  shiftDurationMs = DEFAULT_SHIFT_DURATION_MS,
  issueIntervalMs = DEFAULT_ISSUE_INTERVAL_MS,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  now = () => Date.now(),
  deps = {}
}) {
  const state = stateStore.load();
  const endTime = now() + shiftDurationMs;

  logger.info("Night Shift started", {
    targetRepo: config.targetRepo,
    sonarProjectKey: config.sonarProjectKey,
    shiftHours: shiftDurationMs / 3600000,
    intervalMinutes: issueIntervalMs / 60000
  });

  while (now() < endTime) {
    const tickStart = now();
    try {
      await runTick({ config, stateStore, state, logger, sleep, deps });
    } catch (err) {
      logger.error(`Unexpected error in tick: ${err.message}`);
    }

    const elapsed = now() - tickStart;
    const remainingShift = endTime - now();
    if (remainingShift <= 0) break;

    const waitMs = Math.min(Math.max(0, issueIntervalMs - elapsed), remainingShift);
    if (waitMs > 0) {
      logger.info(`Sleeping ${Math.round(waitMs / 1000)}s until next check`);
      await sleep(waitMs);
    }
  }

  const reportPath = writeMorningReport({ state, runsDir: logger.runsDir, logger });
  logger.info("Night Shift finished", { reportPath });
  return { state, reportPath };
}
