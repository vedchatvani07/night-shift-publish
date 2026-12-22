# Night Shift

Autonomous Node.js agent team built on `@future-agi/omega-core`, `@future-agi/omega-sdk`, and `@future-agi/omega-memory` (following Omega cookbook examples 39, 41, and 52).

## Agents

1. **Scout**: Reads open issues from the SonarQube Cloud API.
2. **Fixer**: Pulls `main`, verifies the issue is still open, fixes only that issue on a new branch using `tirion --prompt` in `C:\Users\VED\night-shift-target`, and opens a pull request with `gh`.
3. **Verifier**: Runs tests and waits for the SonarQube Cloud PR quality gate, merging only if both pass.
4. **Reporter**: Writes an honest morning report (`runs/morning-report-YYYY-MM-DD.md`) with **Fixed**, **Failed**, and **Needs Me** sections.
5. **Merge Gate (`npm run gate`)**: For each open PR in `GITHUB_REPO`, runs hard checks (`npm test`, SonarQube Cloud PR quality gate, `tirion secrets scan --json`, and `npm audit` for high/critical findings), asks Tirion in read-only review mode for logic and security advice (advice only — never overrides a hard check), computes the verdict in code (`ready` only when every hard check passes; any failed, missing, timed-out, or not-run hard check means `blocked`), posts a `night-gate` commit status on the PR head SHA, and posts one summary comment on the PR. Results are saved to `state/night-gate-state.json` keyed by commit SHA so restarts do not re-run finished checks or post twice.

## AI Tools Used

- **Tirion (main tool)**:
  - Used by **Fixer** (`tirion --access workspace --prompt`) to apply minimal fixes for individual SonarQube issues in `TARGET_REPO`.
  - Used by **Merge Gate** (`tirion --mode ask --access workspace --ephemeral --prompt`) in read-only review mode for logic and security advice (advice only).
  - Used by **Merge Gate** (`tirion secrets scan --json`) for local secrets scanning.
- **Omega Agent Framework** (`@future-agi/omega-core`, `@future-agi/omega-sdk`, `@future-agi/omega-memory`): Orchestrates the durable Fix & Verify workflow with checkpoints.
- **OpenRouter / OpenAI-compatible LLM (optional)**: Configured via `OPENROUTER_API_KEY`, `OPENROUTER_MODEL` (default `nvidia/nemotron-3-ultra-550b-a55b:free`), and `OPENROUTER_BASE_URL` (`https://openrouter.ai/api/v1`). When `OPENROUTER_API_KEY` is not set, Omega's built-in echo model is used.

## Setup

1. Copy `.env.example` to `.env` and fill in `SONAR_TOKEN` (and verify `SONAR_PROJECT_KEY`, `SONAR_URL`, `TARGET_REPO`, `GITHUB_REPO`, plus optional `TEST_COMMAND`, `SHIFT_DURATION_MS`, `ISSUE_INTERVAL_MS`):
   ```powershell
   Copy-Item .env.example .env
   ```
   Ensure the `tirion` CLI and authenticated GitHub CLI (`gh auth status`) are installed and available on `PATH`.
2. (Optional) Add your OpenRouter API key to `.env` to use a specific model:
   ```
   OPENROUTER_API_KEY=your_openrouter_key
   OPENROUTER_MODEL=nvidia/nemotron-3-ultra-550b-a55b:free
   OPENROUTER_BASE_URL=https://openrouter.ai/api/v1
   ```
   Without this, the system uses Omega's built-in echo model (no API key needed).
3. Install dependencies:
   ```powershell
   npm.cmd install
   ```
4. Run tests:
   ```powershell
   npm.cmd test
   ```
5. Start the 7-hour night shift (one issue every 20 minutes):
   ```powershell
   npm.cmd start
   ```
6. Run the merge gate across all open PRs in `GITHUB_REPO`:
   ```powershell
   npm.cmd run gate
   ```

## Durability & Rate Limits

- Every step and Omega workflow checkpoint is saved atomically to `state/night-shift-state.json` so a restart resumes without repeating finished work or opening duplicate PRs.
- On rate-limit, quota, or billing errors, state is saved, `"limit reached, waiting"` is logged to `runs/`, and the same step is retried after 2, 5, 15, then every 30 minutes without counting as a failed fix.
