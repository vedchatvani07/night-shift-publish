import { writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  AgentWorkflowRunner,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  defineWorkflow,
  inputStep,
  toolStep,
  agentStep,
  outputStep,
  tool
} from "@future-agi/omega-core";
import { fetchOpenIssues, isIssueStillOpen, waitForPrQualityGate } from "./sonarqube.mjs";
import {
  pullMain,
  createOrCheckoutBranch,
  hasChanges,
  commitAndPush,
  openPr,
  runTests,
  mergePr,
  runCmd
} from "./github.mjs";
import { withRateLimitRetry } from "./rate-limit.mjs";

export function buildFixAndVerifyWorkflow() {
  return defineWorkflow({
    id: "night-shift-fix-verify",
    name: "Night Shift Fix & Verify",
    steps: [
      inputStep(),
      toolStep("fixer_prepare", "fixer_prepare", {
        arguments: { issueKey: "{{input.issueKey}}" }
      }),
      toolStep("fixer_apply", "fixer_apply", {
        arguments: {
          issueKey: "{{input.issueKey}}",
          message: "{{input.message}}",
          component: "{{input.component}}",
          line: "{{input.line}}",
          stillOpen: "{{nodes.fixer_prepare.content.stillOpen}}",
          branchName: "{{nodes.fixer_prepare.content.branchName}}"
        }
      }),
      toolStep("fixer_pr", "fixer_pr", {
        arguments: {
          issueKey: "{{input.issueKey}}",
          message: "{{input.message}}",
          branchName: "{{nodes.fixer_prepare.content.branchName}}",
          applied: "{{nodes.fixer_apply.content.applied}}"
        }
      }),
      toolStep("verifier_check", "verifier_check", {
        arguments: {
          issueKey: "{{input.issueKey}}",
          prNumber: "{{nodes.fixer_pr.content.prNumber}}",
          prUrl: "{{nodes.fixer_pr.content.prUrl}}",
          skipped: "{{nodes.fixer_pr.content.skipped}}"
        }
      }),
      outputStep("final", { inputFrom: "nodes.verifier_check.content" })
    ]
  }).workflow;
}

export function createAgentTools({ config, stateStore, state, logger, sleep, deps = {} }) {
  const sonar = deps.sonar ?? { fetchOpenIssues, isIssueStillOpen, waitForPrQualityGate };
  const gh = deps.gh ?? { pullMain, createOrCheckoutBranch, hasChanges, commitAndPush, openPr, runTests, mergePr, runCmd };
  const tirionRunner =
    deps.tirionRunner ??
    (async (prompt, cwd) => {
      const cmd = "tirion";
      return gh.runCmd(cmd, ["--access", "workspace", "--prompt", prompt], { cwd });
    });

  const retryOpts = {
    saveState: () => stateStore.save(state),
    logger,
    sleep
  };

  const fixerPrepare = tool({
    name: "fixer_prepare",
    description: "Pull main, verify issue is still open, and create a branch.",
    inputSchema: { issueKey: "string" },
    execute: async ({ issueKey }) => {
      return withRateLimitRetry(async () => {
        logger.info(`Fixer: preparing branch for ${issueKey}`);
        stateStore.updateIssue(state, issueKey, { status: "in_progress", currentStep: "fixer_prepare" });

        await gh.pullMain(config.targetRepo);
        const stillOpen = await sonar.isIssueStillOpen({
          baseUrl: config.sonarUrl,
          token: config.sonarToken,
          issueKey
        });

        if (!stillOpen) {
          logger.info(`Fixer: issue ${issueKey} is already resolved on SonarQube`);
          return { stillOpen: false, branchName: null };
        }

        const safeKey = issueKey.replace(/[^a-zA-Z0-9_-]/g, "-");
        const branchName = `fix/sonar-${safeKey}`;
        await gh.createOrCheckoutBranch(config.targetRepo, branchName);
        stateStore.updateIssue(state, issueKey, { branch: branchName });
        return { stillOpen: true, branchName };
      }, retryOpts);
    }
  });

  const fixerApply = tool({
    name: "fixer_apply",
    description: "Run tirion --prompt in targetRepo to fix only this issue.",
    inputSchema: {
      issueKey: "string",
      message: "string",
      component: "string",
      line: "number",
      stillOpen: "boolean",
      branchName: "string"
    },
    execute: async ({ issueKey, message, component, line, stillOpen, branchName }) => {
      if (!stillOpen) return { applied: false };
      return withRateLimitRetry(async () => {
        logger.info(`Fixer: running tirion --prompt for ${issueKey}`);
        stateStore.updateIssue(state, issueKey, { currentStep: "fixer_apply" }); await gh.createOrCheckoutBranch(config.targetRepo, branchName);

        const prompt = [
          `Fix only SonarQube issue ${issueKey}.`,
          `File/Component: ${component}${line ? ` (line ${line})` : ""}.`,
          `Issue: ${message}`,
          `Make the minimal change required, do not run any commands or tests, do not touch unrelated code, and stop right after the edit.`
        ].join(" ");

        await tirionRunner(prompt, config.targetRepo);
        const changed = await gh.hasChanges(config.targetRepo);
        if (!changed) {
          logger.warn(`Fixer: no changes produced for ${issueKey}`);
          return { applied: false };
        }
        return { applied: true };
      }, retryOpts);
    }
  });

  const fixerPr = tool({
    name: "fixer_pr",
    description: "Commit, push, and open a pull request with gh (without duplicating).",
    inputSchema: {
      issueKey: "string",
      message: "string",
      branchName: "string",
      applied: "boolean"
    },
    execute: async ({ issueKey, message, branchName, applied }) => {
      if (!applied) {
        return { skipped: true, prNumber: null, prUrl: null };
      }
      return withRateLimitRetry(async () => {
        logger.info(`Fixer: committing and opening PR for ${issueKey}`);
        stateStore.updateIssue(state, issueKey, { currentStep: "fixer_pr" });

        const existingPr = state.issues[issueKey]?.prNumber;
        if (existingPr) {
          logger.info(`Fixer: PR #${existingPr} already recorded for ${issueKey}, skipping creation`);
          return { skipped: false, prNumber: existingPr, prUrl: state.issues[issueKey].prUrl };
        }

        await gh.commitAndPush(config.targetRepo, branchName, `fix(sonar): resolve ${issueKey}`);
        const pr = await gh.openPr(config.targetRepo, {
          title: `fix(sonar): resolve ${issueKey}`,
          body: `Automated fix for SonarQube issue \`${issueKey}\`.\n\n**Issue:** ${message}`,
          branchName
        });

        stateStore.updateIssue(state, issueKey, { prNumber: pr.prNumber, prUrl: pr.prUrl });
        logger.info(`Fixer: opened PR #${pr.prNumber} (${pr.prUrl})`);
        return { skipped: false, prNumber: pr.prNumber, prUrl: pr.prUrl };
      }, retryOpts);
    }
  });

  const verifierCheck = tool({
    name: "verifier_check",
    description: "Wait for SonarQube PR quality gate, run tests, and merge only if both pass.",
    inputSchema: {
      issueKey: "string",
      prNumber: "number",
      prUrl: "string",
      skipped: "boolean"
    },
    execute: async ({ issueKey, prNumber, prUrl, skipped }) => {
      if (skipped || !prNumber) {
        stateStore.updateIssue(state, issueKey, { status: "needs_me", currentStep: "verifier_check", lastError: "No changes or PR created" });
        stateStore.clearCheckpoint(state, issueKey);
        return { outcome: "needs_me", issueKey };
      }

      return withRateLimitRetry(async () => {
        logger.info(`Verifier: checking tests and SonarQube quality gate for PR #${prNumber}`);
        stateStore.updateIssue(state, issueKey, { currentStep: "verifier_check" });

        let testsPassed = false;
        try {
          testsPassed = await gh.runTests(config.targetRepo, config.testCommand);
        } catch (err) {
          logger.warn(`Verifier: tests failed for ${issueKey}: ${err.message}`);
          stateStore.updateIssue(state, issueKey, { status: "failed", lastError: `Tests failed: ${err.message}` });
          stateStore.clearCheckpoint(state, issueKey);
          return { outcome: "failed", issueKey, prNumber, prUrl };
        }

        const gate = await sonar.waitForPrQualityGate({
          baseUrl: config.sonarUrl,
          token: config.sonarToken,
          projectKey: config.sonarProjectKey,
          prNumber
        });

        if (testsPassed && gate.passed) {
          await gh.mergePr(config.targetRepo, prNumber);
          logger.info(`Verifier: merged PR #${prNumber} for ${issueKey}`);
          stateStore.updateIssue(state, issueKey, { status: "fixed", lastError: null });
          stateStore.clearCheckpoint(state, issueKey);
          return { outcome: "fixed", issueKey, prNumber, prUrl };
        }

        const reason = `Quality gate status: ${gate.status}`;
        logger.warn(`Verifier: PR #${prNumber} did not pass (${reason})`);
        stateStore.updateIssue(state, issueKey, { status: "needs_me", lastError: reason });
        stateStore.clearCheckpoint(state, issueKey);
        return { outcome: "needs_me", issueKey, prNumber, prUrl, reason };
      }, retryOpts);
    }
  });

  return [fixerPrepare, fixerApply, fixerPr, verifierCheck];
}

export async function runIssueWorkflow({ issue, config, stateStore, state, logger, sleep, deps }) {
  const tools = new ToolRegistry();
  for (const t of createAgentTools({ config, stateStore, state, logger, sleep, deps })) {
    tools.register(t);
  }

  const providers = new ProviderRegistry();
  if (config.modelProvider) {
    providers.register(config.modelProvider);
    logger.info(`Using model provider: ${config.modelProvider.options?.model ?? 'OpenRouter'}`);
  }
  const runtime = new OmegaRuntime({ tools, providers });
  const runner = new AgentWorkflowRunner({
    runtime,
    agents: [],
    onEvent: (event) => {
      if (event.kind === "workflow.checkpointed") {
        stateStore.saveCheckpoint(state, issue.key, event.checkpoint);
      }
    }
  });

  const workflow = buildFixAndVerifyWorkflow();
  const input = {
    issueKey: issue.key,
    message: issue.message ?? "",
    component: issue.component ?? "",
    line: issue.line ?? 0
  };

  const savedCheckpoint = state.checkpoints[issue.key];
  if (savedCheckpoint) {
    logger.info(`Resuming ${issue.key} from saved checkpoint (superstep ${savedCheckpoint.superstep})`);
    return runner.resume(workflow, { input }, { checkpoint: savedCheckpoint });
  }
  const result = await runner.run(workflow, { input }); logger.info("Workflow result: " + JSON.stringify(result).slice(0, 1500)); return result;
}

export function writeMorningReport({ state, runsDir = "runs", logger }) {
  mkdirSync(runsDir, { recursive: true });
  const dateStr = new Date().toISOString().slice(0, 10);
  const reportPath = join(runsDir, `morning-report-${dateStr}.md`);

  const triageJob = state.jobs?.triage ?? { whatItDid: "Not run or skipped.", prLinks: [], skipped: "Not run.", attention: "None" };
  const depsJob = state.jobs?.deps ?? { whatItDid: "Not run or skipped.", prLinks: [], skipped: "Not run.", attention: "None" };
  const flakyJob = state.jobs?.flakyTest ?? { whatItDid: "Not run or skipped.", prLinks: [], skipped: "No flaky tests found.", attention: "None" };
  
  const entries = Object.values(state.issues ?? {});
  const fixed = entries.filter((e) => e.status === "fixed");
  const failed = entries.filter((e) => e.status === "failed");
  const needsMe = entries.filter((e) => e.status === "needs_me" || e.status === "in_progress");

  const formatPrLinks = (links) => (links && links.length > 0 ? links.map(l => `- ${l}`).join("\n") : "None");
  const formatIssues = (items) => items.length === 0 ? "None" : items.map(i => `- \`${i.issueKey}\`${i.prUrl ? ` ([PR](${i.prUrl}))` : ""}${i.lastError ? ` — ${i.lastError}` : ""}`).join("\n");

  const md = [
    `# Night Shift Morning Report (${dateStr})`,
    "",
    `Started: ${state.startedAt ?? "N/A"}`,
    `Last run: ${state.lastRunAt ?? "N/A"}`,
    "",
    `## Fixed (${fixed.length})`,
    fixed.length === 0 ? "- None\n" : fixed.map((i) => `- **${i.issueKey}**${i.prUrl ? ` (${i.prUrl})` : ""}${i.lastError ? ` — ${i.lastError}` : ""}`).join("\n") + "\n",
    `## Failed (${failed.length})`,
    failed.length === 0 ? "- None\n" : failed.map((i) => `- **${i.issueKey}**${i.prUrl ? ` (${i.prUrl})` : ""}${i.lastError ? ` — ${i.lastError}` : ""}`).join("\n") + "\n",
    `## Needs Me (${needsMe.length})`,
    needsMe.length === 0 ? "- None\n" : needsMe.map((i) => `- **${i.issueKey}**${i.prUrl ? ` (${i.prUrl})` : ""}${i.lastError ? ` — ${i.lastError}` : ""}`).join("\n") + "\n",
    "## 1. Triage",
    `### What it did`,
    triageJob.whatItDid,
    `### PR Links`,
    formatPrLinks(triageJob.prLinks),
    `### What was skipped and why`,
    triageJob.skipped,
    `### What needs my attention`,
    triageJob.attention,
    "",
    "## 2. Deps",
    `### What it did`,
    depsJob.whatItDid,
    `### PR Links`,
    formatPrLinks(depsJob.prLinks),
    `### What was skipped and why`,
    depsJob.skipped,
    `### What needs my attention`,
    depsJob.attention,
    "",
    "## 3. Flaky test",
    `### What it did`,
    flakyJob.whatItDid,
    `### PR Links`,
    formatPrLinks(flakyJob.prLinks),
    `### What was skipped and why`,
    flakyJob.skipped,
    `### What needs my attention`,
    flakyJob.attention,
    "",
    "## 4. SonarQube",
    `### What it did`,
    `Processed SonarQube open issues: ${fixed.length} fixed, ${failed.length} failed, ${needsMe.length} needing attention.`,
    `### PR Links`,
    formatPrLinks(fixed.map(i => i.prUrl).filter(Boolean)),
    `### What was skipped and why`,
    `Skipped issues already resolved or bypassed.`,
    `### What needs my attention`,
    formatIssues(needsMe.concat(failed)),
    "",
    "## 5. Report",
    `### What it did`,
    `Generated morning report at ${reportPath}.`,
    `### PR Links`,
    "None",
    `### What was skipped and why`,
    "None",
    `### What needs my attention`,
    "None"
  ].join("\n");

  writeFileSync(reportPath, md, "utf8");
  logger?.info(`Reporter: wrote morning report to ${reportPath}`);
  return reportPath;
}
