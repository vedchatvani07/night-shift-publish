import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  GateStateStore,
  computeGateVerdict,
  classifySonarGateResult,
  runMergeGate
} from "../src/gate.mjs";

function makeTempDir() {
  return mkdtempSync(join(tmpdir(), "night-gate-test-"));
}

function makeBaseDeps(overrides = {}) {
  const calls = {
    checkout: 0,
    tests: 0,
    sonar: 0,
    secrets: 0,
    audit: 0,
    review: 0,
    statuses: [],
    comments: []
  };

  const deps = {
    listOpenPrs: async () => [
      {
        number: 7,
        title: "fix(sonar): demo issue",
        headRefName: "fix/sonar-demo",
        headRefOid: "abc1234567890",
        url: "https://github.com/org/repo/pull/7"
      }
    ],
    checkoutPr: async () => {
      calls.checkout += 1;
    },
    runTestsCheck: async () => {
      calls.tests += 1;
      return { status: "passed", summary: "npm test passed" };
    },
    runSonarCheck: async () => {
      calls.sonar += 1;
      return { status: "passed", sonarStatus: "OK", summary: "SonarQube quality gate passed (OK)" };
    },
    runSecretsScan: async () => {
      calls.secrets += 1;
      return { status: "passed", summary: "No actionable secrets found" };
    },
    runAuditCheck: async () => {
      calls.audit += 1;
      return { status: "passed", high: 0, critical: 0, summary: "npm audit: 0 high, 0 critical" };
    },
    runTirionReview: async () => {
      calls.review += 1;
      return { status: "advice", summary: "Tirion review complete", advice: "looks fine" };
    },
    postCommitStatus: async (payload) => {
      calls.statuses.push(payload);
    },
    postPrComment: async (payload) => {
      calls.comments.push(payload);
    },
    ...overrides
  };

  return { deps, calls };
}

const baseConfig = {
  githubRepo: "org/repo",
  targetRepo: ".",
  sonarUrl: "https://sonarcloud.io",
  sonarToken: "test-token",
  sonarProjectKey: "org_repo",
  testCommand: "npm test"
};

test("a failing test blocks the merge gate", async () => {
  const dir = makeTempDir();
  try {
    const store = new GateStateStore(join(dir, "gate-state.json"));
    const { deps, calls } = makeBaseDeps({
      runTestsCheck: async () => ({ status: "failed", summary: "npm test failed (exit 1)" })
    });

    const results = await runMergeGate({ config: baseConfig, gateStateStore: store, deps });
    assert.equal(results.length, 1);
    assert.equal(results[0].verdict.verdict, "blocked");
    assert.equal(results[0].verdict.ready, false);
    assert.ok(results[0].verdict.blocking.some((b) => b.name === "tests" && b.status === "failed"));
    assert.equal(calls.statuses.length, 1);
    assert.equal(calls.statuses[0].verdict.ready, false);
    assert.equal(calls.comments.length, 1);
    assert.match(calls.comments[0].body, /Night Gate: BLOCKED/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a missing SonarQube result blocks the merge gate", async () => {
  const dir = makeTempDir();
  try {
    const store = new GateStateStore(join(dir, "gate-state.json"));
    const { deps, calls } = makeBaseDeps({
      runSonarCheck: async () => classifySonarGateResult(null)
    });

    const results = await runMergeGate({ config: baseConfig, gateStateStore: store, deps });
    assert.equal(results[0].verdict.verdict, "blocked");
    assert.equal(results[0].verdict.ready, false);
    assert.ok(results[0].verdict.blocking.some((b) => b.name === "sonarqube" && b.status === "missing"));
    assert.equal(calls.statuses[0].verdict.verdict, "blocked");

    // Also verify verdict directly when sonarqube key is absent or timed_out or not_run
    assert.equal(
      computeGateVerdict({
        tests: { status: "passed" },
        secrets: { status: "passed" },
        audit: { status: "passed" }
      }).verdict,
      "blocked"
    );
    assert.equal(
      computeGateVerdict({
        tests: { status: "passed" },
        sonarqube: { status: "timed_out" },
        secrets: { status: "passed" },
        audit: { status: "passed" }
      }).verdict,
      "blocked"
    );
    assert.equal(
      computeGateVerdict({
        tests: { status: "passed" },
        sonarqube: { status: "passed" },
        secrets: { status: "not_run" },
        audit: { status: "passed" }
      }).verdict,
      "blocked"
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a restart posts nothing twice and skips already-finished checks for the same SHA", async () => {
  const dir = makeTempDir();
  try {
    const stateFile = join(dir, "gate-state.json");
    const store1 = new GateStateStore(stateFile);
    const first = makeBaseDeps();

    const r1 = await runMergeGate({ config: baseConfig, gateStateStore: store1, deps: first.deps });
    assert.equal(r1[0].verdict.verdict, "ready");
    assert.equal(first.calls.tests, 1);
    assert.equal(first.calls.sonar, 1);
    assert.equal(first.calls.secrets, 1);
    assert.equal(first.calls.audit, 1);
    assert.equal(first.calls.review, 1);
    assert.equal(first.calls.statuses.length, 1);
    assert.equal(first.calls.comments.length, 1);

    // Simulate restart with a fresh GateStateStore reading the saved file
    const store2 = new GateStateStore(stateFile);
    const second = makeBaseDeps();
    const r2 = await runMergeGate({ config: baseConfig, gateStateStore: store2, deps: second.deps });
    assert.equal(r2[0].verdict.verdict, "ready");
    assert.equal(second.calls.checkout, 0);
    assert.equal(second.calls.tests, 0);
    assert.equal(second.calls.sonar, 0);
    assert.equal(second.calls.secrets, 0);
    assert.equal(second.calls.audit, 0);
    assert.equal(second.calls.review, 0);
    assert.equal(second.calls.statuses.length, 0);
    assert.equal(second.calls.comments.length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a Tirion 'looks fine' never overrides a failed check", async () => {
  const dir = makeTempDir();
  try {
    const store = new GateStateStore(join(dir, "gate-state.json"));
    const { deps, calls } = makeBaseDeps({
      runAuditCheck: async () => ({
        status: "failed",
        high: 1,
        critical: 0,
        summary: "npm audit: 1 high, 0 critical"
      }),
      runTirionReview: async () => ({
        status: "passed",
        summary: "Tirion review: looks fine",
        advice: "Everything looks fine to me, safe to merge!"
      })
    });

    const results = await runMergeGate({ config: baseConfig, gateStateStore: store, deps });
    assert.equal(results[0].verdict.verdict, "blocked");
    assert.equal(results[0].verdict.ready, false);
    assert.ok(results[0].verdict.blocking.some((b) => b.name === "audit" && b.status === "failed"));
    assert.equal(calls.statuses[0].verdict.verdict, "blocked");
    assert.match(calls.comments[0].body, /looks fine/i);
    assert.match(calls.comments[0].body, /Advice only/i);
    assert.match(calls.comments[0].body, /Night Gate: BLOCKED/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
