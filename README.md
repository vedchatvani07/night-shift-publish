# Night Shift

An automated night-shift maintenance daemon that continuously keeps repositories healthy, triages incoming issues, updates minor dependencies, detects and resolves flaky tests, and addresses SonarQube findings.

## What It Does

- **Issue Triage**: Automatically lists open, unlabeled issues in a GitHub repository and classifies them using an LLM (or heuristic fallback) into categories (`bug`, `docs`, `enhancement`, `question`), applying the corresponding label.
- **Dependency Updates (`Deps`)**: Checks `npm outdated` for patch-level updates in the target repository, installs safe updates, runs tests, and opens automated Pull Requests when verification passes.
- **Flaky Test Detection & Resolution**: Runs the test suite multiple times on `main` to detect flaky tests, isolates them, invokes an automated fix, verifies stability across 5 repeated runs, and opens Pull Requests for resolved tests.
- **SonarQube Integration**: Scouts SonarQube Cloud for open issues and runs an iterative fix workflow to address them.
- **Morning Reports**: Generates comprehensive status and progress reports of all jobs run during the shift.

> **Note on Triage Job Status**: The triage job currently fails with `"config.modelProvider.chat is not a function"`. Claude and Gemini also helped with planning and debugging.

## Setup

1. Clone the repository and install dependencies:
   ```bash
   npm install
   ```
2. Copy `.env.example` to `.env` and fill in the required environment variables:
   - `SONAR_TOKEN` (Required)
   - `OPENROUTER_API_KEY` (Optional, enables LLM classification)
   - `GITHUB_REPO` / `TARGET_REPO`

## Running

- Start the night shift daemon:
   ```bash
   npm start
   ```
- Run tests:
   ```bash
   npm test
   ```
- Run the CLI gate:
   ```bash
   npm run gate
   ```

Run logs and the morning report are in the runs/ folder.
