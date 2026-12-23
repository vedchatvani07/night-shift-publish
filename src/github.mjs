import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export async function runCmd(cmd, args, { cwd, env } = {}) {
  try {
    const running = execFileAsync(cmd, args, {
      cwd,
      env: env ?? process.env,
      windowsHide: true, timeout: 1200000,
      maxBuffer: 10 * 1024 * 1024
    });
    running.child.stdin?.end(); const { stdout, stderr } = await running; return { stdout: stdout.trim(), stderr: stderr.trim() };
  } catch (err) {
    const msg = `${err.message}\n${err.stderr ?? ""}`.trim();
    const wrapped = new Error(`Command failed (${cmd} ${args.join(" ")}): ${msg}`);
    wrapped.code = err.code;
    wrapped.stdout = err.stdout;
    wrapped.stderr = err.stderr;
    throw wrapped;
  }
}

export async function pullMain(targetRepo) {
  await runCmd("git", ["checkout", "main"], { cwd: targetRepo });
  await runCmd("git", ["pull", "origin", "main"], { cwd: targetRepo });
}

export async function createOrCheckoutBranch(targetRepo, branchName) {
  try {
    await runCmd("git", ["checkout", "-b", branchName], { cwd: targetRepo });
  } catch {
    await runCmd("git", ["checkout", branchName], { cwd: targetRepo });
  }
}

export async function hasChanges(targetRepo) {
  const { stdout } = await runCmd("git", ["status", "--porcelain"], { cwd: targetRepo });
  return stdout.length > 0;
}

export async function commitAndPush(targetRepo, branchName, message) {
  await runCmd("git", ["add", "-A"], { cwd: targetRepo });
  await runCmd("git", ["commit", "-m", message], { cwd: targetRepo });
  await runCmd("git", ["push", "-u", "origin", branchName], { cwd: targetRepo });
}

export async function findExistingPr(targetRepo, branchName) {
  const { stdout } = await runCmd("gh", ["pr", "list", "--head", branchName, "--json", "number,url"], { cwd: targetRepo });
  const list = JSON.parse(stdout || "[]");
  return list.length > 0 ? { prNumber: list[0].number, prUrl: list[0].url } : null;
}

export async function openPr(targetRepo, { title, body, branchName }) {
  const existing = await findExistingPr(targetRepo, branchName);
  if (existing) return existing;

  const { stdout } = await runCmd(
    "gh",
    ["pr", "create", "--title", title, "--body", body, "--head", branchName, "--base", "main"],
    { cwd: targetRepo }
  );
  const prUrl = stdout.split(/\r?\n/).find((l) => l.startsWith("http")) ?? stdout;
  const match = /\/pull\/(\d+)/.exec(prUrl);
  return { prNumber: match ? Number(match[1]) : null, prUrl };
}

export async function runTests(targetRepo, testCommand = "npm test") {
  const parts = testCommand.split(/\s+/);
  const cmd = parts[0] === "npm" && process.platform === "win32" ? "npm.cmd" : parts[0];
  if (process.platform === "win32") await runCmd("cmd.exe", ["/d", "/c", testCommand], { cwd: targetRepo }); else await runCmd(cmd, parts.slice(1), { cwd: targetRepo });
  return true;
}

export async function mergePr(targetRepo, prNumber) {
  await runCmd("gh", ["pr", "merge", String(prNumber), "--squash", "--delete-branch"], { cwd: targetRepo });
}

export async function listUnlabeledIssues(githubRepo) {
  const { stdout } = await runCmd("gh", [
    "issue",
    "list",
    "--repo",
    githubRepo,
    "--state",
    "open",
    "--json",
    "number,title,body,labels"
  ]);
  const issues = JSON.parse(stdout || "[]");
  return issues.filter((i) => !i.labels || i.labels.length === 0);
}

export async function addIssueLabel(githubRepo, issueNumber, label) {
  await runCmd("gh", [
    "issue",
    "edit",
    String(issueNumber),
    "--repo",
    githubRepo,
    "--add-label",
    label
  ]);
}

export function isPatchUpdate(currentStr, targetStr) {
  if (!currentStr || !targetStr) return false;
  const parseSemver = (s) => {
    const m = /^\D*(\d+)\.(\d+)\.(\d+)/.exec(String(s).trim());
    if (!m) return null;
    return [Number(m[1]), Number(m[2]), Number(m[3])];
  };
  const c = parseSemver(currentStr);
  const t = parseSemver(targetStr);
  if (!c || !t) return false;
  return c[0] === t[0] && c[1] === t[1] && t[2] > c[2];
}

export async function getNpmOutdated(targetRepo) {
  try {
    const cmd = process.platform === "win32" ? "cmd.exe" : "npm";
    const args = process.platform === "win32"
      ? ["/d", "/c", "npm outdated --json"]
      : ["outdated", "--json"];
    const { stdout } = await runCmd(cmd, args, { cwd: targetRepo });
    return JSON.parse(stdout || "{}");
  } catch (err) {
    if (err.stdout) {
      try {
        return JSON.parse(err.stdout);
      } catch {}
    }
    const text = err.message || "";
    const jsonMatch = text.match(/\{[\s\S]*\}/);
    if (jsonMatch) {
      try {
        return JSON.parse(jsonMatch[0]);
      } catch {}
    }
    return {};
  }
}

export async function installPackage(targetRepo, pkg, version) {
  const cmd = process.platform === "win32" ? "cmd.exe" : "npm";
  const args = process.platform === "win32"
    ? ["/d", "/c", `npm install ${pkg}@${version}`]
    : ["install", `${pkg}@${version}`];
  await runCmd(cmd, args, { cwd: targetRepo });
}

export function parseFailedTestNames(output) {
  if (!output) return [];
  const lines = output.split(/\r?\n/);
  const failed = new Set();
  for (const line of lines) {
    const trimmed = line.trim();
    const nodeTestMatch = /^[✖×]\s+(.+?)(?:\s+\([0-9.]+m?s\))?$/.exec(trimmed);
    if (nodeTestMatch) {
      failed.add(nodeTestMatch[1].trim());
      continue;
    }
    const tapMatch = /^not ok\s+\d*\s*-?\s*(.+?)(?:\s+#.*)?$/.exec(trimmed);
    if (tapMatch) {
      failed.add(tapMatch[1].trim());
      continue;
    }
  }
  return Array.from(failed);
}

export async function runTestRun(targetRepo, testCommand = "npm test") {
  const parts = testCommand.split(/\s+/);
  const cmd = process.platform === "win32" ? "cmd.exe" : (parts[0] === "npm" ? "npm" : parts[0]);
  const args = process.platform === "win32" ? ["/d", "/c", testCommand] : parts.slice(1);
  try {
    const { stdout, stderr } = await runCmd(cmd, args, { cwd: targetRepo });
    return { passed: true, failedTests: [], stdout, stderr };
  } catch (err) {
    const fullOut = `${err.stdout ?? ""}\n${err.stderr ?? ""}\n${err.message}`;
    const failedTests = parseFailedTestNames(fullOut);
    return { passed: false, failedTests, stdout: err.stdout ?? "", stderr: fullOut };
  }
}
