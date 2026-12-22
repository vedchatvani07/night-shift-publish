import "dotenv/config";
import { Logger } from "./logger.mjs";
import { GateStateStore, runMergeGate } from "./gate.mjs";

function loadGateConfig() {
  const sonarToken = process.env.SONAR_TOKEN;
  if (!sonarToken) {
    throw new Error("Missing SONAR_TOKEN in .env");
  }
  return {
    sonarToken,
    sonarProjectKey: process.env.SONAR_PROJECT_KEY ?? "vedchatvani07_night-shift-target",
    sonarUrl: process.env.SONAR_URL ?? "https://sonarcloud.io",
    targetRepo: process.env.TARGET_REPO ?? "C:\\Users\\VED\\night-shift-target",
    githubRepo: process.env.GITHUB_REPO ?? "vedchatvani07/night-shift-target",
    testCommand: process.env.TEST_COMMAND ?? "npm test"
  };
}

const config = loadGateConfig();
const logger = new Logger({ runsDir: "runs", filename: `night-gate-${new Date().toISOString().slice(0, 10)}.log` });
const gateStateStore = new GateStateStore();

const results = await runMergeGate({ config, gateStateStore, logger });
const blocked = results.filter((r) => !r.verdict.ready);
if (blocked.length > 0) {
  process.exitCode = 1;
}
