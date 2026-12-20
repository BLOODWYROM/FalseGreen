# FalseGreen

**Your tests passed. But would they catch the bug?**

FalseGreen is a project for the WeMakeDevs Night Shift Hackathon 2026. Its goal
is to find changes that slip past a passing Python test suite, generate regression
tests for them, and report verified gaps overnight.

## Milestone 3: mutation testing and Omega review

FalseGreen now runs a selected pytest suite against a clean copy of a Python
module, then changes one comparison at a time and reruns the suite. For example,
changing `price < limit` to `price <= limit` checks whether the suite distinguishes
the boundary. A survivor is a reason to investigate, **not a confirmed defect**:
the change may be equivalent or the code may never run.

The Python CLI produces per-run reports without model or cloud credentials.
An optional Omega team reviews one eligible survivor and proposes a structured
case. It does not execute proposals, edit tests, verify a gap, schedule an
overnight run or build a dashboard.

## Architecture

1. **Selection and isolation** — `engine/runner.py` accepts one explicit target
   and test path. `engine/isolation.py` takes a filtered snapshot. Each baseline,
   mutation and retry gets a new disposable copy and Python process.
2. **Discovery** — `engine/mutations.py` uses AST comparisons and token positions
   to switch `<` ↔ `<=`, `>` ↔ `>=`, or `==` ↔ `!=`. Every link in a chain is a
   separate experiment. IDs depend on the relative path, source and one-based
   operator position; discovery records both versions of the expression.
3. **Execution** — `engine/executor.py` starts `engine/_pytest_worker.py` using
   the active Python interpreter. Pytest hooks capture collection, test phases,
   assertion failures and skips. `ExecutionPolicy` controls retries, per-attempt
   timeouts and batches of eight. Batches run sequentially, not in parallel.
4. **Scoring and reports** — `engine/scoring.py` compares each run with the
   baseline. `engine/reporting.py` writes the summary and evidence under `runs/`.
5. **Verification** — `engine/verification.py` compares existing and generated
   tests on original and modified code. `VERIFIED` requires the same predeclared
   test and assertion to pass on the original and fail on the modification.
   A nonzero pytest exit code is not enough. See the [evidence contract](docs/verification.md)
   for the five verdicts, input requirements and precedence.
6. **Omega review** — `integrations/omega_reports.py` rechecks report evidence
   with the engine. `agents/` uses the public Omega SDK, core workflow runner
   and an in-memory Scout session. It combines the checkpoint saver from
   [cookbook 39](https://docs.futureagi.com/docs/omega/cookbook/39-crash-safe-workflow/)
   with the sequential, previous-only handoff from
   [cookbook 46](https://docs.futureagi.com/docs/omega/cookbook/46-planner-solver-verifier-team/).

## Setup

Use Python 3.13 and Node.js 22.18.0 or newer with npm. From the repository root
in a POSIX shell:

```sh
python3.13 -m venv .venv
source .venv/bin/activate
python -m pip install -r requirements.txt
npm ci
```

In a new shell, activate `.venv` again. No `.env` file is needed for this milestone.

## Reproduce a mutation experiment

From the repository root with `.venv` active:

```sh
python -m engine.runner \
  --target engine/policies.py \
  --tests tests/test_policies.py \
  --max-mutants 10
```

Use relative paths to a Python module and a test file or directory. Run only
on projects you are authorized to test. The default limit is 10 edits in source
order; discovery counts all eligible operators even if fewer are executed.
`--timeout 60` caps each pytest attempt in seconds, `--retries 2` allows two
additional attempts for errors/timeouts, and `--budget 300` caps the available
execution time across attempts. Copying, cleanup and report I/O can add overhead.
The CLI exits 0 for a completed run, 1 for an invalid baseline or an exhausted
budget that prevents further execution, and 2 for invalid input or a setup error.

- **BASELINE_FAILED**: the original suite was not clean, complete and nonempty,
  or the worker could not confirm the target import. No mutants are scheduled.
- **DETECTED**: the same suite completed with a failing `assert` or a failed
  `pytest.raises` context-manager expectation directly in a test body.
- **SURVIVED**: the same suite completed cleanly on the edited module.
- **INCONCLUSIVE**: evidence is ambiguous, including errors, timeouts, skips,
  xfail/xpass, changed test selection and failures from fixtures or helpers.

The score is `100 × detected / (detected + survived)`. Inconclusive experiments
are separate. No conclusive results means `N/A` in text and `null` in JSON.
A mutation score does not verify a generated regression test.

The printed `runs/<run-id>/` directory contains `summary.json` (settings,
counts and baseline attempts), `mutations.json` (executed edits and attempts),
`events.jsonl` (UTC events and durations), and `report.md`. Inspect the final
attempt of each experiment for its evidence. Parameter IDs are hashed; expression
text, tracebacks, environment values and stdout/stderr are not copied to reports.

### Scope and limitations

- Use trusted, UTF-8 Python projects with ordinary project-root imports on
  macOS or Linux. The temporary copies isolate edits, **not hostile code**.
  Tests can still access external resources or absolute paths. Do not run
  untrusted tests or tests that write to live systems.
- Only Python files are copied. Hidden paths, symlinks, dependency trees,
  common private configuration and credential names, caches, runs and reports
  are filtered out. This is not a secret scanner. Non-Python fixtures, project
  pytest configuration, inherited environment variables and auto-loaded third-party
  plugins are not carried over. Projects requiring them may behave differently.
- The target must be imported under its dotted project-relative name and resolve
  to the copied file. This checks imports, not line coverage. The engine does not
  infer equivalence, prove causality, or establish that a test is deterministic.
  Prefer focused test selections. Workers reject nested FalseGreen runs, so the
  engine's own orchestration tests are unsuitable as a mutation target suite.

## Start and resume an Omega review

Use the repository root, an active Python environment, and a trusted local
checkout. Generate a report with the **unchanged** isolation test suite, or
use the policy experiment above. Supply the 32-character ID printed between
`runs/` and `/`, not a filesystem path.

```sh
python -m engine.runner --target engine/isolation.py --tests tests/test_isolation.py \
  --max-mutants 10 --timeout 10 --budget 45 --retries 0
```

For live inference, set `OMEGA_API_KEY` in the environment using your secret
manager. Set `OMEGA_BASE_URL` to a trusted HTTPS OpenAI-compatible API base
(not the full `/chat/completions` endpoint) and `OMEGA_MODEL` to a Chat
Completions model that accepts an output token limit and returns JSON. For
example, with an OpenAI key already exported:

```sh
export OMEGA_BASE_URL=https://api.openai.com/v1
export OMEGA_MODEL=gpt-4o-mini
read -r REPORT_ID  # paste the Python run ID, then press Enter
npm run omega:start -- "$REPORT_ID"
```

An empty eligible set returns `status=no-candidate` without requiring model
settings or making a request. Otherwise this can incur provider charges.
There is no production mock mode. The CLI prints a **new** `run_id` for the
application. To exercise a controlled stop, use the following **instead of**
the normal start above, then resume from another shell with the same checkout,
Python environment and model settings:

```sh
npm run omega:start -- "$REPORT_ID" --pause-after-scout
# In a fresh shell, after restoring the environment:
read -r RUN_ID  # paste the application run_id, not the Python report ID
npm run omega:resume -- "$RUN_ID"
```

- **Eligibility:** the adapter reads only `runs/<id>/{summary,mutations}.json`
  (8 MB each, 10-second adapter timeout), rejects symlinks and checks the
  completed baseline, current mutation identities, counts and final attempts.
  Keep the original report, target and tests in place. Evidence is not signed;
  use only trusted reports. A report describes the suite at the time it ran.
- **Scout** ranks up to ten actual survivors from `engine/isolation.py`'s
  `validate_selection` and `engine/policies.py`'s `ExecutionPolicy.should_retry`
  and `ExecutionPolicy.execution_timeout`. It sees mutation metadata, including
  operator changes, not source files or pytest output. Only a supplied ID is
  accepted. The gap explanation is private to the run.
- **Reviewer** has no memory or tools. Its only task input is the selected
  function's static contract, signature and permitted test interface. Neither
  Scout's rationale nor mutation metadata is forwarded. Responses are validated
  as case data (`inputs`, `expected`) or an `insufficient` explanation, not code.
- **Recovery:** read `.omega/<run_id>/state.json` locally for `decisions`,
  `calls`, UTC `activity` and the actual Omega `checkpoint`. The owner-only
  directory (0700) and file (0600) are ignored by Git. Checkpoints and validated
  decisions are flushed and atomically renamed. Resume on the same host, one
  process at a time. Omega continues from its saved graph boundary under the
  same application ID; a completed Scout selection is not requested again.
  An interrupted, unsaved request may incur another charge on explicit resume.
- **Limits:** four sequential workflow steps, 70 seconds per workflow invocation,
  one turn per agent, 512 output tokens and 30 seconds per call. No automatic
  retries. Each agent may make at most two calls across restarts, including
  one explicit retry. A normal successful review uses two calls total.

## Verify locally

```sh
python -m pip check
pytest --cov --cov-report=term-missing --cov-report=xml
ruff check engine tests
ruff format --check engine tests
npm run typecheck
npm run test:omega
```

The Omega tests use fresh Python reports and a test-only offline transport.
They exercise process restart, interruption during review, input isolation,
invalid evidence, private persistence and call limits without needing a key.

The pytest command measures branch coverage and writes `coverage.xml` locally.
SonarQube Cloud is the planned quality gate. This milestone does not upload
coverage, run a cloud analysis or change any quality gate.

## Credentials and version control

Use Git and GitHub for source control. Keep credentials in a secret manager or
local environment, never in source or `.env.example`. The template documents
reserved variable names only. Git ignores local environment files, dependencies,
checkpoints, agent state, coverage and run outputs. Ignore rules are not a secret
scanner: inspect `git status --short` and `git diff --cached` before committing.

## Tooling disclosure

Tirion is the primary coding agent. ChatGPT assists with planning and technical
guidance. Python, pytest, pytest-cov, Pydantic and Ruff support the deterministic
engine. TypeScript uses strict checks and the official `@future-agi/omega-core`,
`@future-agi/omega-sdk` and `@future-agi/omega-memory` packages.

## License

[MIT](LICENSE) © 2026 Aditya Rao.
