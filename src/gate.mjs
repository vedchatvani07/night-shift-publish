import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { runCmd, runTests } from "./github.mjs";
import { waitForPrQualityGate } from "./sonarqube.mjs";

export const HARD_CHECKS = Object.freeze(["tests", "sonarqube", "secrets", "audit"]);
export const GATE_STATUS_CONTEXT = "night-gate";

export function defaultGateState() {
  return {
    shas: {}
  };
}

export class GateStateStore {
  constructor(stateFile = join("state", "night-gate-state.json")) {
    this.stateFile = stateFile;
    mkdirSync(dirname(this.stateFile), { recursive: true });
  }

  load() {
    if (!existsSync(this.stateFile)) {
      return defaultGateState();
    }
    const raw = readFileSync(this.stateFile, "utf8");
    const parsed = JSON.parse(raw);
    return {
      ...defaultGateState(),
      ...parsed,
      shas: parsed.shas ?? {}
    };
  }

  save(state) {
    mkdirSync(dirname(this.stateFile), { recursive: true });
    const tmp = `${this.stateFile}.tmp`;
    writeFileSync(tmp, JSON.stringify(state, null, 2), "utf8");
    renameSync(tmp, this.stateFile);
  }

  ensureSha(state, sha, meta = {}) {
    if (!state.shas[sha]) {
      state.shas[sha] = {
        sha,
        prNumber: meta.prNumber ?? null,
        headRefName: meta.headRefName ?? null,
        checks: {},
        verdict: null,
        statusPosted: false,
        statusPostedAt: null,
        commentPosted: false,
        commentPostedAt: null
      };
    } else if (meta.prNumber != null || meta.headRefName != null) {
      state.shas[sha].prNumber = meta.prNumber ?? state.shas[sha].prNumber;
      state.shas[sha].headRefName = meta.headRefName ?? state.shas[sha].headRefName;
    }
    return state.shas[sha];
  }

  saveCheck(state, sha, checkName, result) {
    const entry = this.ensureSha(state, sha);
    entry.checks[checkName] = {
      ...result,
      finishedAt: result.finishedAt ?? new Date().toISOString()
    };
    this.save(state);
    return entry.checks[checkName];
  }

  saveVerdict(state, sha, verdict) {
    const entry = this.ensureSha(state, sha);
    entry.verdict = verdict;
    this.save(state);
    return verdict;
  }

  markStatusPosted(state, sha) {
    const entry = this.ensureSha(state, sha);
    entry.statusPosted = true;
    entry.statusPostedAt = new Date().toISOString();
    this.save(state);
  }

  markCommentPosted(state, sha) {
    const entry = this.ensureSha(state, sha);
    entry.commentPosted = true;
    entry.commentPostedAt = new Date().toISOString();
    this.save(state);
  }
}

export function computeGateVerdict(checks = {}) {
  const blocking = [];
  for (const name of HARD_CHECKS) {
    const check = checks[name];
    if (!check || check.status !== "passed") {
      blocking.push({
        name,
        status: check?.status ?? "missing",
        summary: check?.summary ?? "Check result missing"
      });
    }
  }
  const ready = blocking.length === 0;
  return {
    verdict: ready ? "ready" : "blocked",
    ready,
    blocking
  };
}

function execCapture(cmd, args, { cwd, env, timeout = 300000 } = {}) {
  return new Promise((resolve) => {
    const child = execFile(
      cmd,
      args,
      {
        cwd,
        env: env ?? process.env,
        windowsHide: true,
        timeout,
        maxBuffer: 10 * 1024 * 1024
      },
      (error, stdout, stderr) => {
        resolve({
          error: error ?? null,
          exitCode: error ? (typeof error.code === "number" ? error.code : null) : 0,
          code: error?.code ?? null,
          killed: Boolean(error?.killed),
          stdout: (stdout ?? "").toString().trim(),
          stderr: (stderr ?? "").toString().trim()
        });
      }
    );
    child.stdin?.end();
  });
}

function parseJsonSafe(text) {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export function classifySonarGateResult(gate) {
  if (!gate || !gate.status) {
    return { status: "missing", sonarStatus: "MISSING", summary: "SonarQube quality gate result missing" };
  }
  if (gate.passed === true && gate.status === "OK") {
    return { status: "passed", sonarStatus: "OK", summary: "SonarQube quality gate passed (OK)" };
  }
  if (gate.status === "TIMEOUT") {
    return { status: "timed_out", sonarStatus: "TIMEOUT", summary: "SonarQube quality gate timed out" };
  }
  if (gate.status === "NONE" || gate.status === "MISSING") {
    return { status: "missing", sonarStatus: gate.status, summary: `SonarQube quality gate missing (${gate.status})` };
  }
  return {
    status: "failed",
    sonarStatus: gate.status,
    summary: `SonarQube quality gate failed (${gate.status})`
  };
}

export async function defaultListOpenPrs(githubRepo) {
  const { stdout } = await runCmd("gh", [
    "pr",
    "list",
    "--repo",
    githubRepo,
    "--state",
    "open",
    "--json",
    "number,title,headRefName,headRefOid,url"
  ]);
  return JSON.parse(stdout || "[]");
}

export async function defaultCheckoutPr(targetRepo, pr) {
  await runCmd("git", ["fetch", "origin", pr.headRefName], { cwd: targetRepo });
  await runCmd("git", ["checkout", pr.headRefOid], { cwd: targetRepo });
}

export async function defaultRunTestsCheck({ targetRepo, testCommand = "npm test" }) {
  try {
    const passed = await runTests(targetRepo, testCommand);
    if (passed) {
      return { status: "passed", summary: `${testCommand} passed` };
    }
    return { status: "failed", summary: `${testCommand} returned non-passing result` };
  } catch (err) {
    const timedOut = err.code === "ETIMEDOUT" || /timed?\s*out/i.test(err.message ?? "");
    return {
      status: timedOut ? "timed_out" : "failed",
      summary: `${testCommand} ${timedOut ? "timed out" : "failed"}: ${(err.message ?? "").slice(0, 300)}`
    };
  }
}

export async function defaultRunSonarCheck({ sonarUrl, sonarToken, sonarProjectKey, prNumber }) {
  try {
    const gate = await waitForPrQualityGate({
      baseUrl: sonarUrl,
      token: sonarToken,
      projectKey: sonarProjectKey,
      prNumber
    });
    return classifySonarGateResult(gate);
  } catch (err) {
    return {
      status: "missing",
      sonarStatus: "ERROR",
      summary: `SonarQube quality gate error: ${(err.message ?? "").slice(0, 300)}`
    };
  }
}

export async function defaultRunSecretsScan({ targetRepo }) {
  const res = await execCapture("tirion", ["secrets", "scan", "--json", "--no-progress"], { cwd: targetRepo });
  if (res.code === "ENOENT") {
    return { status: "not_run", summary: "tirion secrets scanner not available" };
  }
  if (res.killed || res.code === "ETIMEDOUT") {
    return { status: "timed_out", summary: "tirion secrets scan timed out" };
  }

  const parsed = parseJsonSafe(res.stdout);
  if (res.exitCode === 0) {
    return {
      status: "passed",
      summary: "No actionable secrets found (tirion secrets scan)"
    };
  }
  if (res.exitCode === 1) {
    const findingCount = Array.isArray(parsed?.findings)
      ? parsed.findings.length
      : typeof parsed?.finding_count === "number"
        ? parsed.finding_count
        : null;
    const incomplete = parsed?.coverage?.complete === false || parsed?.complete === false;
    const detail = findingCount !== null
      ? `${findingCount} actionable finding(s)`
      : incomplete
        ? "incomplete coverage"
        : "actionable findings or scan failure";
    return {
      status: "failed",
      findings: findingCount,
      incomplete,
      summary: `tirion secrets scan blocked: ${detail}`
    };
  }
  return {
    status: "not_run",
    summary: `tirion secrets scan did not complete (exit ${res.exitCode ?? res.code ?? "unknown"})`
  };
}

export async function defaultRunAuditCheck({ targetRepo }) {
  const res = process.platform === "win32"
    ? await execCapture("cmd.exe", ["/d", "/c", "npm audit --json"], { cwd: targetRepo })
    : await execCapture("npm", ["audit", "--json"], { cwd: targetRepo });

  if (res.code === "ENOENT") {
    return { status: "not_run", high: null, critical: null, summary: "npm audit not available" };
  }
  if (res.killed || res.code === "ETIMEDOUT") {
    return { status: "timed_out", high: null, critical: null, summary: "npm audit timed out" };
  }

  const parsed = parseJsonSafe(res.stdout);
  const vulns = parsed?.metadata?.vulnerabilities;
  if (!vulns || (typeof vulns.high !== "number" && typeof vulns.critical !== "number")) {
    return {
      status: "not_run",
      high: null,
      critical: null,
      summary: `npm audit produced no parseable report (exit ${res.exitCode ?? res.code ?? "unknown"})`
    };
  }

  const high = Number(vulns.high ?? 0);
  const critical = Number(vulns.critical ?? 0);
  const summary = `npm audit: ${high} high, ${critical} critical`;
  return {
    status: high > 0 || critical > 0 ? "failed" : "passed",
    high,
    critical,
    summary
  };
}

export async function defaultRunTirionReview({ targetRepo, pr }) {
  const prompt = [
    `Perform a read-only logic and security review of PR #${pr.number} (${pr.title ?? pr.headRefName ?? pr.headRefOid}).`,
    `Do not modify any files or run destructive commands.`,
    `Summarize any logic bugs, security risks, or edge cases concisely. Your response is advice only.`
  ].join(" ");

  const res = await execCapture(
    "tirion",
    ["--mode", "ask", "--access", "workspace", "--ephemeral", "--prompt", prompt],
    { cwd: targetRepo }
  );

  if (res.code === "ENOENT") {
    return { status: "not_run", summary: "Tirion CLI not available for review", advice: null };
  }
  if (res.killed || res.code === "ETIMEDOUT") {
    return { status: "timed_out", summary: "Tirion review timed out", advice: null };
  }
  if (res.exitCode !== 0) {
    return {
      status: "not_run",
      summary: `Tirion review exited ${res.exitCode ?? res.code ?? "unknown"}`,
      advice: (res.stderr || res.stdout || "").slice(0, 2000) || null
    };
  }
  const advice = (res.stdout || "").slice(0, 4000);
  return {
    status: "advice",
    summary: "Tirion read-only review completed (advice only)",
    advice
  };
}

export async function defaultPostCommitStatus({ githubRepo, sha, verdict }) {
  const state = verdict.ready ? "success" : "failure";
  const description = verdict.ready
    ? "All hard checks passed"
    : `Blocked: ${verdict.blocking.map((b) => `${b.name}=${b.status}`).join(", ")}`.slice(0, 140);
  await runCmd("gh", [
    "api",
    `repos/${githubRepo}/statuses/${sha}`,
    "-X",
    "POST",
    "-f",
    `state=${state}`,
    "-f",
    `context=${GATE_STATUS_CONTEXT}`,
    "-f",
    `description=${description}`
  ]);
}

export function formatGateComment({ pr, sha, checks, verdict }) {
  const heading = verdict.ready ? "READY" : "BLOCKED";
  const rows = HARD_CHECKS.map((name) => {
    const c = checks[name];
    const status = c?.status ?? "missing";
    const summary = c?.summary ?? "Check result missing";
    return `| \`${name}\` | **${status}** | ${summary} |`;
  });

  const sections = [
    `## Night Gate: ${heading}`,
    "",
    `PR: #${pr.number} | Commit: \`${sha}\``,
    "",
    "| Hard Check | Status | Summary |",
    "| --- | --- | --- |",
    ...rows
  ];

  if (!verdict.ready) {
    sections.push(
      "",
      `Blocking checks: ${verdict.blocking.map((b) => `\`${b.name}\` (${b.status})`).join(", ")}`
    );
  }

  const review = checks.tirionReview;
  sections.push(
    "",
    "### Tirion Read-Only Review (Advice Only)",
    "",
    review?.advice
      ? review.advice
      : (review?.summary ?? "No review advice recorded."),
    "",
    "_Advice only — never overrides any hard check verdict._"
  );

  return sections.join("\n");
}

export async function defaultPostPrComment({ githubRepo, prNumber, body }) {
  await runCmd("gh", ["pr", "comment", String(prNumber), "--repo", githubRepo, "--body", body]);
}

export async function runMergeGateForPr({ pr, config, gateStateStore, gateState, logger, deps = {} }) {
  const sha = pr.headRefOid;
  const entry = gateStateStore.ensureSha(gateState, sha, {
    prNumber: pr.number,
    headRefName: pr.headRefName
  });

  const checkoutPr = deps.checkoutPr ?? defaultCheckoutPr;
  const runTestsCheck = deps.runTestsCheck ?? defaultRunTestsCheck;
  const runSonarCheck = deps.runSonarCheck ?? defaultRunSonarCheck;
  const runSecretsScan = deps.runSecretsScan ?? defaultRunSecretsScan;
  const runAuditCheck = deps.runAuditCheck ?? defaultRunAuditCheck;
  const runTirionReview = deps.runTirionReview ?? defaultRunTirionReview;
  const postCommitStatus = deps.postCommitStatus ?? defaultPostCommitStatus;
  const postPrComment = deps.postPrComment ?? defaultPostPrComment;

  const needsLocalCheckout =
    !entry.checks.tests || !entry.checks.secrets || !entry.checks.audit || !entry.checks.tirionReview;

  if (needsLocalCheckout) {
    logger?.info(`Gate: checking out PR #${pr.number} (${sha.slice(0, 7)})`);
    await checkoutPr(config.targetRepo, pr);
  }

  if (!entry.checks.tests) {
    logger?.info(`Gate: running npm test for PR #${pr.number} (${sha.slice(0, 7)})`);
    const result = await runTestsCheck({ targetRepo: config.targetRepo, testCommand: config.testCommand });
    gateStateStore.saveCheck(gateState, sha, "tests", result);
  }

  if (!entry.checks.sonarqube) {
    logger?.info(`Gate: waiting for SonarQube PR quality gate for PR #${pr.number} (${sha.slice(0, 7)})`);
    const result = await runSonarCheck({
      sonarUrl: config.sonarUrl,
      sonarToken: config.sonarToken,
      sonarProjectKey: config.sonarProjectKey,
      prNumber: pr.number
    });
    gateStateStore.saveCheck(gateState, sha, "sonarqube", result);
  }

  if (!entry.checks.secrets) {
    logger?.info(`Gate: running secrets scan for PR #${pr.number} (${sha.slice(0, 7)})`);
    const result = await runSecretsScan({ targetRepo: config.targetRepo });
    gateStateStore.saveCheck(gateState, sha, "secrets", result);
  }

  if (!entry.checks.audit) {
    logger?.info(`Gate: running npm audit for PR #${pr.number} (${sha.slice(0, 7)})`);
    const result = await runAuditCheck({ targetRepo: config.targetRepo });
    gateStateStore.saveCheck(gateState, sha, "audit", result);
  }

  if (!entry.checks.tirionReview) {
    logger?.info(`Gate: requesting Tirion read-only review for PR #${pr.number} (${sha.slice(0, 7)})`);
    const result = await runTirionReview({ targetRepo: config.targetRepo, pr });
    gateStateStore.saveCheck(gateState, sha, "tirionReview", result);
  }

  const verdict = computeGateVerdict(entry.checks);
  gateStateStore.saveVerdict(gateState, sha, verdict);

  if (!entry.statusPosted) {
    logger?.info(`Gate: posting ${GATE_STATUS_CONTEXT} status (${verdict.verdict}) on ${sha.slice(0, 7)}`);
    await postCommitStatus({ githubRepo: config.githubRepo, sha, verdict });
    gateStateStore.markStatusPosted(gateState, sha);
  } else {
    logger?.info(`Gate: status already posted for ${sha.slice(0, 7)}, skipping`);
  }

  if (!entry.commentPosted) {
    const body = formatGateComment({ pr, sha, checks: entry.checks, verdict });
    logger?.info(`Gate: posting summary comment on PR #${pr.number} (${sha.slice(0, 7)})`);
    await postPrComment({ githubRepo: config.githubRepo, prNumber: pr.number, body });
    gateStateStore.markCommentPosted(gateState, sha);
  } else {
    logger?.info(`Gate: comment already posted for PR #${pr.number} (${sha.slice(0, 7)}), skipping`);
  }

  return { prNumber: pr.number, sha, checks: entry.checks, verdict };
}

export async function runMergeGate({ config, gateStateStore, logger, deps = {} }) {
  const listOpenPrs = deps.listOpenPrs ?? defaultListOpenPrs;
  const gateState = gateStateStore.load();
  const prs = await listOpenPrs(config.githubRepo);

  if (!prs.length) {
    logger?.info(`Gate: no open PRs found in ${config.githubRepo}`);
    return [];
  }

  const results = [];
  for (const pr of prs) {
    const result = await runMergeGateForPr({
      pr,
      config,
      gateStateStore,
      gateState,
      logger,
      deps
    });
    results.push(result);
  }
  return results;
}

