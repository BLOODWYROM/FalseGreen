# FalseGreen

**Your tests passed. But would they catch the bug?**

FalseGreen is a project for the WeMakeDevs Night Shift Hackathon 2026. Its goal
is to find changes that slip past a passing Python test suite, generate regression
tests for them, and report verified gaps overnight.

## Milestone 2: comparison mutation testing

FalseGreen now runs a selected pytest suite against a clean copy of a Python
module, then changes one comparison at a time and reruns the suite. For example,
changing `price < limit` to `price <= limit` checks whether the suite distinguishes
the boundary. A survivor is a reason to investigate, **not a confirmed defect**:
the change may be equivalent or the code may never run.

The local CLI produces per-run reports without model or cloud credentials.
Test generation, AI agents, overnight orchestration and the dashboard are not
implemented.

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
6. **Orchestration (planned)** — `agents/` is reserved for TypeScript workflows
   using Omega, and `integrations/` for external adapters. `tests/omega.contract.ts`
   checks SDK/core agent type compatibility and memory store types without
   creating agents, opening stores or calling a service.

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

## Verify locally

```sh
python -m pip check
pytest --cov --cov-report=term-missing --cov-report=xml
ruff check engine tests
ruff format --check engine tests
npm run typecheck
```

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
