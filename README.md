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
  Report selections must match a supported pair exactly: `engine/isolation.py`
  with `tests/test_isolation.py` or the disposable `tests/test_demo.py` fixture,
  or `engine/policies.py` with `tests/test_policies.py`. Both targets also accept
  the `tests` directory. This restriction applies to Omega, not the general
  mutation runner. The adapters use `.venv/bin/python` from the checkout that
  contains the CLI, never a Python executable found via the caller's `PATH`.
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
- **Validation:** `stage=reviewer_proposal code=invalid_proposal` includes a fixed
  `reason` such as `input_count`, `test_path` or `retry_expected`. The diagnostic
  does not quote the model response. A rejected case is never executed.
- **Limits:** four sequential workflow steps per invocation, 70 seconds per invocation,
  one turn per agent, 512 output tokens and 30 seconds per call. Each agent may
  make at most two calls across restarts. The Groq Qwen adapter uses JSON object
  mode with temperature zero. Only HTTP 400 `json_validate_failed` on the first
  Scout or primary Reviewer request can consume the second call automatically.
  The fresh prompt contains no failed generation. Other failures do not trigger
  this retry. A normal successful review uses two calls total.

## Verify a completed review locally

From the same trusted checkout with the Python environment active, use the
**application** `run_id` from `omega:start`, not the Python report ID:

```sh
npm run omega:repair -- <application_run_id>
```

Replace the placeholder with the 32-character ID. No model settings or model
calls are required. This command uses fixed local pytest templates for the three
supported functions, not live Tirion generation. It does not install a test or
modify the application checkpoint, original report, or target. The Python
verifier runs the existing, generated-only and combined suites on original and
mutated copies. Only the intended assertion may fail on the mutation. The same
trusted-code limitations as the mutation runner apply.

Repeat the command to recover. Owner-only `.omega/<run_id>/repair.json` records
validation, preparation, verification and completion. A finished verification
can be republished without running pytest again. A disrupted six-run verification
restarts as a unit. Reuse requires matching decisions, report evidence, template
and Python snapshot. Older application states without a report digest can check
only the original survivor metadata and report consistency until first repair.

Read `reports/<run_id>/repair.json` or `repair.md` for the verdict, timestamps
and actual matrix. `NO_CANDIDATE` means no eligible survivor or an insufficient
proposal. A completed negative verdict is a result, not a CLI failure. Rejected
requests exit nonzero and, when storage is available, write separate
`rejection.json` and `rejection.md` without replacing a completed report.

### Optional supervised Tirion author

Only from a separate, authorized terminal in the trusted checkout, with the
Python environment active and Tirion installed and signed in, run:

```sh
read -r RUN_ID  # paste the completed application run ID, then press Enter
npm run omega:repair -- "$RUN_ID" --author tirion
```

Without `--author tirion` the reviewed local template remains the default.
The opt-in command may incur provider charges. Omega Core's stdio worker runtime
starts the installed `tirion` executable in a new empty temporary directory.
It sends a public contract, the validated case and the permitted pytest interface
on stdin. No project copy, mutation, checkpoint, Scout rationale or provider key
is passed. The local sandbox forwards the normal home, PATH, temporary directory
and optional `TIRION_HOME`, not arbitrary environment variables. Tirion must be
able to authenticate normally from that directory. Tools and subagents are
disabled; approval requests fail rather than being approved unattended. The
worker runs locally, not inside a VM: use a trusted executable and configuration.

Each attempt has a 90-second Tirion timeout and 95-second supervisor limit.
Only plain Python stdout (4096 bytes maximum) is accepted. Workspace changes,
excess output, worker errors and timeouts stop the run. Invalid tests can get
one revision; attempts are charged before launch, at most two across restarts.
There is no template fallback. Only a test that passes the restricted Python
AST grammar and matches the exact case proceeds to pytest.

Three complete six-run matrices must agree to verify. Each worker test execution
has a 10-second timeout, each matrix a 90-second outer limit. Rerun the same
command to recover the validated test and completed combinations; a combination
interrupted before its receipt was saved may repeat. Private test source and
execution evidence stay under `.omega/<run_id>/repair-tirion*.json`. Sanitized
results are `reports/<run_id>/repair-tirion.{json,md}` or
`rejection-tirion.{json,md}`. They are distinct from template results and the
`scripted` worker used only by the offline test harness. No authored test is
installed into the project.

### Request one independent selection case

A valid test that passes on both versions is **INCONCLUSIVE**, not a verified
repair. The reports now name the public fixture category (individual Python test
file, Python test suite directory or same module as target). When every run
passed with consistent collection and assertion evidence, you may explicitly
request a different documented selection category. Use the same run ID and
author mode as the completed primary verification:

```sh
# Supervised author, with model settings and Tirion authorization available:
npm run omega:repair -- "$RUN_ID" --author tirion --alternative
cat "reports/$RUN_ID/repair-tirion-alternative.md"

# For a template primary instead:
npm run omega:repair -- "$RUN_ID" --alternative
cat "reports/$RUN_ID/repair-alternative.md"
```

This opt-in step may incur provider charges. The independent Reviewer sees only
public contract information and eligible fixture categories, not previous
answers or verification outcomes. It must choose a new category or return
`insufficient`. Repeated categories are rejected, even with a changed expected
value. The second case uses the remaining Reviewer call and, in supervised mode,
the remaining author attempt. There is no additional revision or automatic retry.
A prior retry that exhausted either required budget prevents a new call. A lost
response after dispatch still consumes the reservation.

The primary verdict stays unchanged. Alternative decisions and verification
receipts live separately under `.omega/<run_id>/alternative/`. Repeat the same
command to recover saved work; a stale snapshot, incomplete evidence, an error
or a timeout does not qualify for another case. An ineffective second case is
also **INCONCLUSIVE**. Rejected attempts have separate `rejection*-alternative`
reports. Use a fresh review after changing the Python snapshot.

## Night shift: unattended local audits

From this trusted checkout on macOS or Linux, use the project `.venv` and
Node 22.18+ as above. Set up the normal Omega provider and sign in to Tirion
before a paid run. For unattended use the launcher must be a regular executable
at `~/.local/bin/tirion`; it and its `.local` and `bin` directories must belong
to you and not be group/world writable. Missing authorization fails closed.
Never point the CLI at an untrusted checkout. The process runs in the foreground;
keep the host awake and use a persistent terminal. No launch daemon is installed.

```sh
npm run nightshift:start -- \
  --duration-minutes 10 \
  --interval-minutes 2 \
  --author tirion \
  --max-model-calls 8 \
  --max-author-calls 2
```

For a 370-minute stability run covering all seven validated pairs, use this
**instead** of the short command. On macOS, `caffeinate -i` prevents idle sleep
while the command runs; keep the laptop open and connected to power. A ten-minute
interval samples changes in outcomes without continuously repeating the same work.

```sh
caffeinate -i npm run nightshift:start -- \
  --duration-minutes 370 --interval-minutes 10 --author tirion \
  --max-model-calls 8 --max-author-calls 4 \
  --include scoring --include verification --include mutations \
  --include regression --include omega_reports
```

The process prints `shift_id=<id>` and `pid=<pid>`. In a second shell from the
same checkout, substitute the printed shift ID (not an application or report ID):

```sh
read -r SHIFT_ID
npm run nightshift:status -- "$SHIFT_ID"
cat "runs/nightshift/$SHIFT_ID/morning-report.md"
cat "runs/nightshift/$SHIFT_ID/summary.json"
cat "runs/nightshift/$SHIFT_ID/events.jsonl"
```

After an interruption, with the original environment restored:

```sh
npm run nightshift:resume -- "$SHIFT_ID"
```

All five start options are required. Durations and intervals are integer minutes
(1–1440); call limits are integers (0–1000). For deterministic-only operation set
both limits to zero. `--author tirion` is the only CLI author. Each round audits
`engine/isolation.py` against `tests/test_isolation.py` and `engine/policies.py`
against `tests/test_policies.py`. Optionally append `--include scoring`,
`--include mutations` or `--include verification` to add the corresponding
`engine/<name>.py` and `tests/test_<name>.py` pair. `--include regression` and
`--include omega_reports` exercise the restricted test validator and report
validator in `integrations/` against their corresponding `tests/test_<name>.py`
suites. These five optional pairs are deterministic only. No orchestration or
nested worker suites, free-form paths, commands or duplicate names are accepted.
At most 1500 audits may be scheduled. The integration validators run up to 32
mutants each; engine modules run up to ten. All have a 45-second engine budget,
10-second pytest attempts and no execution retries.

- One round starts immediately. Subsequent rounds compare baseline, mutation
  outcomes and classifications to the preceding observation for instability.
  Scheduling uses operating time, not wall-clock catch-up. A slow round never
  overlaps another. An admitted round drains even if this exceeds the requested
  duration. SIGINT/SIGTERM pause at a stage boundary (idle checks at most 30 s
  apart); SIGKILL may lose time since the last persisted boundary. Status is a
  read-only view of the **last checkpoint**, not a process liveness probe.
- Each supported audit offers one previously unseen survivor to Scout. Other IDs
  remain eligible if observed surviving again. A new shift has a new budget.
  New work needs two model slots and an author slot. An automatic Groq JSON
  retry consumes a persisted reservation; a Scout retry must leave one slot for
  Reviewer. Exhausted retries, rate limits and other provider failures terminate
  that job, not the deterministic audits. A qualifying primary may use the
  remaining Reviewer and author slots for an independent alternative. Primary
  and alternative verdicts and evidence links stay separate. The workflow
  never installs tests, commits or publishes changes.
- `.omega/nightshift/<shift_id>/state.json` is owner-only. It binds the Python
  snapshot, scheduler modules, queue, child IDs, reservations and receipts.
  A POSIX lock excludes a second writer for that shift and is inherited by the
  Python adapters. A restart after an uncertain external author launch waits
  out its 100-second safety window. Interrupted calls still count. Completed
  reports and native agent checkpoints are reused; interrupted, unpublished
  deterministic work may run again. Source changes stop the shift as stale;
  start a new shift rather than editing state. Offline downtime is not charged.
- `morning-report.md` separates distinct mutation IDs from repeat observations,
  identifies verified gaps, records changed outcomes and links back to each
  audit and verification. Unique survivor and inconclusive counts mean **at least
  once** during the shift, not mutually exclusive final states. Review its
  recommended next actions before making any source changes.
- The public ledger contains stage timings, job IDs, outcome counts, failure
  categories and evidence references, never prompts, code or raw checkpoints.
  Model and author counts are reservations, not a billing statement. Agent time
  includes independent verification. Reports are regenerated from committed
  state; a crash between files can leave a projection one checkpoint behind.
  `npm run test:nightshift` uses disposable projects, mocked transport, scripted
  workers and an accelerated idle clock. Its `offline-test` reports are not live
  unattended-runtime evidence.

## Verify locally

```sh
python -m pip check
pytest --cov --cov-report=term-missing --cov-report=xml
ruff check engine tests
ruff format --check engine tests
npm run typecheck
npm run test:omega
npm run test:nightshift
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
