# FalseGreen

**Your tests passed. But would they catch the bug?**

FalseGreen is a project for the WeMakeDevs Night Shift Hackathon 2026. Its goal
is to find changes that slip past a passing Python test suite, generate regression
tests for them, and report verified gaps overnight.

## Milestone 1: foundation

The Python classifier and scheduling policies work on structured inputs. The
TypeScript project checks public Future AGI Omega types at compile time. There
is no mutation runner, test generator, agent workflow, overnight report or
working dashboard yet. No model or cloud credentials are needed for local checks.

## Architecture

1. **Selection** — `engine/policies.py` admits a new mutation only when both
   existing-suite runs pass and the mutation is not known to be equivalent.
   `ExecutionPolicy` defaults to two retries for errors/timeouts, 60 seconds per
   attempt (capped by remaining time), and batches of eight. A future executor
   must enforce the returned limits.
2. **Verification** — `engine/verification.py` compares existing and generated
   tests on original and modified code. `VERIFIED` requires the same predeclared
   test and assertion to pass on the original and fail on the modification.
   A nonzero pytest exit code is not enough. See the [evidence contract](docs/verification.md)
   for the five verdicts, input requirements and precedence.
3. **Orchestration (planned)** — `agents/` is reserved for TypeScript workflows
   using Omega, and `integrations/` for external adapters. `tests/omega.contract.ts`
   checks SDK/core agent type compatibility and memory store types without
   creating agents, opening stores or calling a service.
4. **Output (planned)** — `runs/` and `reports/` are private local output
   locations. `dashboard/` is reserved for a later milestone. `tests/` contains
   the Python unit tests alongside the TypeScript contract check.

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
