# FalseGreen

**Your tests passed. But would they catch the bug?**

A green build tells you the tests passed, not which mistakes they would catch.
FalseGreen changes one Python comparison at a time in disposable copies, runs
pytest, and asks agents to investigate surviving changes. A separate Python
verifier checks each proposed regression test on both versions before reporting
a gap. A developer decides what belongs in the maintained suite.

Built by **Aditya Rao** for the **WeMakeDevs NightShift hackathon** ·
[GitHub](https://github.com/BLOODWYROM/FalseGreen) ·
[SonarQube Cloud](https://sonarcloud.io/project/overview?id=BLOODWYROM_FalseGreen) ·
[MIT](LICENSE)

[Results](#recorded-results-not-a-simulation) · [Public evidence](#public-evidence) ·
[Architecture](#architecture) · [Recovery demo](#separate-recovery-demo) ·
[Developer setup](#setup) · [Validation](#verify-locally) · [Limitations](#known-limitations)

## Judge quick start · overnight evidence dashboard

**One verified gap:** the existing tests passed even when `validate_selection`
reversed its Python-file check. Compare the two generated proposals to see why
only the second one caught the change.

Use a current-user-owned POSIX checkout, Node.js 22.18+ and npm. The clone and
install need network access unless cached. The evidence review runs offline:
**no Python environment, keys, model calls, Cloud requests or scheduler**.

```sh
umask 022
git clone https://github.com/BLOODWYROM/FalseGreen.git
cd FalseGreen
npm ci --include=dev --no-audit --no-fund
node --test --test-name-pattern='reviewed overnight artifact|judge evidence' tests/dashboard.test.ts
npm run dashboard:judge
```

Open **http://127.0.0.1:5173/**. Stop any other dashboard on that port first;
Ctrl-C stops the preview. Look for **Reviewed historical snapshot** in the
sidebar. This builds the normal UI and reads only the pinned [public evidence](docs/overnight.json),
not local runs or an arbitrary export. Missing or modified evidence fails closed.
The three checks compare the original log with the dashboard, reconcile the
published results and test isolation from local runs. The original log is used
by the tests, **not** served by the dashboard.

1. **Overview → View verification evidence**: switch between Primary and
   Alternative. Compare *Mutant + generated test* across all three repetitions.
2. **Mutation Explorer**: filter by `isolation`, open `11a0af6ebf7e836999dc`
   and expand an observation. **Execution Timeline**: filter by the associated
   job ID to see both handoffs. **Agent Workflow** shows reservations, not
   proof that every external request succeeded.
3. **Code Quality**: compare the saved analysis revision with the missing
   workflow revision. **Morning Report** offers a derived brief and JSON, not
   the original Markdown or raw execution logs.

### Recorded results, not a simulation

Live-origin shift `f662dddd75326b8297ffcca6efd45591` ran from
`2026-12-21T21:23:50.842Z` to `2026-12-22T03:33:51.066Z`. Its 6h 10m of
operating time included **5h 59m 22s of scheduled idle time**, 10m 4.709s of
mutation audits, 22.480s of agent and verification activity and 10.805s of
other overhead. It did not spend six hours calling models.

| What to check | Recorded evidence |
|---|---|
| Execution | 37 rounds × 7 targets, 259 scheduled, 259 completed, 0 pending, 1,309 events, 0 workflow failures, 0 recorded restarts |
| Mutation observations | 2,183 total = 59 distinct IDs + 2,124 repeats |
| Outcomes | 185 detected, 518 survived, 1,480 inconclusive (`ERROR`) |
| Detection among conclusive observations | 185 / (185 + 518) = 26.32%; not source coverage or a unique-ID score |
| Survived at least once | 14 distinct IDs: 1 verified regression gap and 13 unresolved, not 14 confirmed bugs |
| Reservations | 3/8 model calls (Scout 1, Reviewer 2); 2/4 supervised author calls |

### Why one green test missed the change

Mutation `11a0af6ebf7e836999dc` in [`validate_selection`](engine/isolation.py#L68)
changed `tests.suffix != ".py"` to `tests.suffix == ".py"`. The [existing
isolation fixture](tests/test_isolation.py#L8) selects a **directory**. So did the
primary proposal. For a directory, `not (root / tests).is_dir()` is false, so
Python skips the suffix comparison. Both versions pass. The alternative selected
an **individual Python test file**: the original accepts it; the mutant rejects it.

The independent verifier repeated each row **three times** with the same result.
“Augmented” means existing tests plus the proposed test. An expected failure must
hit the intended assertion, not just crash the process.

| Scenario | Expected | Primary: directory | Alternative: file |
|---|---|---|---|
| Original + existing | Pass | Pass | Pass |
| Mutant + existing | Pass | Pass | Pass |
| Original + generated | Pass | Pass | Pass |
| Mutant + generated | Assertion failure | Pass (missed) | Assertion failure |
| Original + augmented | Pass | Pass | Pass |
| Mutant + augmented | Assertion failure | Pass (missed) | Assertion failure |
| **Matched checks** | **18 per proposal** | **12/18 · INCONCLUSIVE** | **18/18 · VERIFIED** |

This demonstrates a test gap, not a defect in the original implementation.
Review the intended behavior, readability and maintenance cost before adopting a
proposal. No generated test was installed.

### SonarQube: commit quality versus release readiness

The **post-run** SonarQube Cloud observation retrieved at
`2026-12-23T01:54:48.165Z` matched clean HEAD
`2f90e8dfb0332791dc177ce036c396a5edbc92b2`. Gate **PASSED**, release
**NEEDS_REVIEW**. The branch measures reported zero bugs, vulnerabilities and
code smells, A ratings for reliability, security and maintainability, and 0%
duplication. **Cloud coverage was unavailable**, not zero. The integration
checks the analysis revision against local HEAD and rechecks the branch analysis;
release readiness also considers workflow completeness and findings. The shift predates Git binding:
there was no embedded completion check or Sonar event. The later gate does not
certify the overnight source, this evidence package or today's branch. The
verified gap, unresolved survivors and inconclusive observations require review.

## Public evidence

| File | Provenance and purpose |
|---|---|
| [events.jsonl](runs/nightshift/f662dddd75326b8297ffcca6efd45591/events.jsonl) | **Original, unchanged** live execution log. One line per event: shift ID, mode, UTC, stage, result, duration and job ID. No redactions. |
| [docs/overnight.json](docs/overnight.json) | **Derived, reviewed** dashboard v1 projection. Includes mutation histories, proposal matrices, agent handoffs, timeline and one separate quality supplement. It is not the original ledger. |

The [projection](dashboard/project.ts) checked the original ledger, stage order,
matched source metadata, both receipts and the saved post-run report. The
archive pins the clean-checkout observation above, not whichever report happens
to be newest on a developer's machine. A later local observation of the same
commit recorded a dirty tree; it is not the source of this snapshot. The event
projection moves the constant shift ID and mode out of each row. The judge test
restores those fields and compares every entry in order with the original log.

The **Morning Report** page renders a brief from these fields. The original
Markdown, raw job ledger, generated test bodies and private state are not shipped.
The archive uses two-space indentation and a final LF. Inspect `shifts[0].events`, `mutations[].history`,
`investigations[0].{primary,alternative}.matrix` and `supplement`. Join on
`jobId` and mutation ID; receipt references identify the originals, not links
to downloadable files. The judge tests recount observations, check matrix
outcomes and revalidate the saved quality decision without private inputs.

SHA-256 of `docs/overnight.json` (also checked at startup):
`032d52716c16381a6a1198b2388951c8e51058a638356c8016ca42162c3daaa5`.
Verify both files from the checkout root (`sha256sum` also works on Linux):

```sh
shasum -a 256 docs/overnight.json runs/nightshift/f662dddd75326b8297ffcca6efd45591/events.jsonl
```

The original log SHA-256 is `0300973ff5729775afdeddc759944832f4a1eaf4ecfff0b478a7c4651aca30b3`.

<details>
<summary>Full source SHA-256 manifest (only events.jsonl is distributed verbatim)</summary>

```text
374fbf9155f34ac6516d3dc653b1dc24c29f19055d6fbd98abb5c0a6aa870ec1  summary.json
0300973ff5729775afdeddc759944832f4a1eaf4ecfff0b478a7c4651aca30b3  events.jsonl
68bfcf13c0ba71db293055237c995feae89599afc8ebfd41ead11c08c8fb6a8f  morning-report.md
3830d088275510c790743cb4310038da84631786656cfb42652ce4159210d46a  repair-tirion.json
4d5024d11f1a9593398aa46b658af2c2285f1760683d29ef80536b8fc471f366  repair-tirion-alternative.json
eea6a53905ba714eb70affe3ecf9986466a3f0decd65be03b93649d74f364d3a  post-run quality.json
```

</details>

## Known limitations

The projection preserves public IDs, UTC timestamps, relative source locations,
selected comparisons, outcomes and timing. It excludes raw reports, generated
code, prompts, responses, credentials and Omega checkpoints. This is a way to
inspect recorded evidence, not rerun the experiment or independently authenticate
its origin. The digest checks for changes relative to this checkout; it is not a
signature. For your own local evidence use [developer mode](#dashboard-operation-and-evidence-boundary).

## Mutation testing and Omega review

FalseGreen now runs a selected pytest suite against a clean copy of a Python
module, then changes one comparison at a time and reruns the suite. For example,
changing `price < limit` to `price <= limit` checks whether the suite distinguishes
the boundary. A survivor is a reason to investigate, **not a confirmed defect**:
the change may be equivalent or the code may never run.

The Python CLI produces per-run reports without model or cloud credentials.
An optional Omega team reviews one eligible survivor and proposes a structured
case. Independent verification and overnight scheduling are separate stages.
[SonarQube Cloud](#sonarqube-cloud-and-release-readiness) reports commit quality
alongside, not in place of, the regression evidence.

## Architecture

**Tirion** was the primary coding agent for development, including the dashboard,
evidence checks and regression tests. **Omega** is the actual runtime for Scout
and Reviewer. At execution time, Tirion also acts as a supervised Author; it
does not decide whether its own test worked.

```mermaid
flowchart TD
    S[Durable scheduler] --> A[Isolated Python mutation audits]
    A -->|Eligible survivor| B[Omega Scout]
    B --> C[Omega Reviewer]
    C --> D[Supervised Tirion Author]
    D --> V[Independent Python verifier]
    V -->|Eligible retry within budget| C
    S <-->|Queue, IDs and reservations| K[(Private checkpoint)]
    K -->|Resume unfinished work| S
    A --> L[Shift ledger and events]
    V --> L
    L --> P[Validated evidence projection]
    Q[SonarQube Cloud analysis] --> R[Revision check and release policy]
    L --> R
    R --> P
    P --> H[Reviewed archive and original log cross-check]
    H --> U[Loopback dashboard and morning report]
```

### Separate recovery demo

The overnight log records **zero restarts**. To demonstrate recovery separately,
after [developer setup](#setup) run these [isolated process tests](tests/nightshift.test.ts#L136):

```sh
node --test --test-name-pattern='SIGKILL' tests/nightshift.test.ts
```

These tests actually kill a child process in a disposable project, with offline
model transport, scripted authoring and an accelerated clock. One checks the
same shift ID under a new PID, unchanged completed jobs, calls and receipts.
The other interrupts Reviewer and checks that the audit, Scout decision and
charged reservation survive. The scheduler persists job identities and budgets
before external calls, locks out a second writer and resumes unfinished work.
Unpublished work may repeat; a reserved call is not proof of a response. This is
process-crash evidence, not a power-loss test or a restart of the live shift.

### Implementation details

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

In a new shell, activate `.venv` again. No `.env` file is needed for the dashboard.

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

## SonarQube Cloud and release readiness

M6 reads [FalseGreen on SonarQube Cloud](https://sonarcloud.io/project/overview?id=BLOODWYROM_FalseGreen)
(`BLOODWYROM_FalseGreen`, `main`) from the checkout root. Public reads need no
credentials. If access requires authentication, inject `SONAR_TOKEN` with
**Browse** permission through a secret manager into the process environment.
No `.env` file is loaded. Never pass a token on the command line. A supplied
token is used as a [Bearer header](https://docs.sonarsource.com/sonarqube-cloud/appendices/web-api);
a rejected token is not retried anonymously.

```sh
npm run sonar:status                        # read only, human-readable
npm run --silent sonar:status -- --json     # one JSON document on stdout
npm run sonar:report                        # also publish a new JSON/Markdown pair
# Use the completed shift ID from the original morning report:
read -r SHIFT_ID
npm run --silent sonar:report -- --shift "$SHIFT_ID" --json
```

Both commands accept `--json` and `--shift <32 lowercase hex characters>`.
`status` writes no evidence. `report` prints the destination to stderr and
atomically publishes `quality.json` and `quality.md` together under a unique,
owner-only `quality-reports/<uuid>/` directory, even for an unavailable gate.
`--shift` reads only the completed public `runs/nightshift/<id>/summary.json`.
It never resumes work or updates that directory, private checkpoints or
`reports/`. The **post-run supplement** records its own retrieval time and
checkout revision separately from shift completion. Older summaries have no
Git binding: the scheduler's snapshot digest is **not** a commit SHA.

### Workflow evidence consistency and permissions

Before a shift summary can support a release decision, `workflowEvidence()`
reconstructs and reconciles the public ledger instead of trusting declared
totals:

- **Job identity and ordering:** every job must have required fields, a valid
  unique 64-hex identity reconstructed from the shift ID, top-level snapshot,
  round and target, valid unique 32-hex `reportId` and `applicationId` values,
  configured target membership, round ordering and a complete audit.
- **Mutation identity:** on one snapshot, completed rounds for a target must
  repeat the same IDs in source order, though outcomes may change. IDs are
  path-specific and cannot be shared across targets. The audit cap is 10
  trials, or 32 for `regression` and `omega_reports`. The summary alone cannot
  establish how many mutations discovery found before applying that cap.
- **Mutation scoring:** null, malformed and incomplete trials are rejected.
  Trial classifications must match `engine/scoring.py` (`DETECTED` with
  `ASSERTION_FAILED`, `SURVIVED` with `PASSED`, and `INCONCLUSIVE` with any
  valid `Outcome`, preserving collection and evidence mismatches). Per-audit
  counts, aggregate `mutations`, `coverage` and each configured `byTarget` row
  must match the trials, including unique and repeated IDs, survivors,
  inconclusive outcomes and changes since the preceding audit of that target.
  `verifiedMutations` and `unresolved` are cross-checks, not proof of a gap.
- **Call budgets:** Scout plus Reviewer reservations must match `modelCalls`;
  Author reservations must match `authorCalls`. Both totals must fit their
  respective limits. Offers and alternative reviews constrain the reservation
  counts; JSON retries consume model budget. A reservation does not prove a
  successful request.
- **Verification receipts:** candidates, offered IDs, primary/alternative
  receipt paths, application IDs, supervised 18-check matrices and resolution
  outcomes (`NO_CANDIDATE`, `ALREADY_OBSERVED`, `DETERMINISTIC_ONLY`,
  `BUDGET_EXHAUSTED`, primary `INCONCLUSIVE` followed by alternative
  `VERIFIED`) must agree. Survival alone is never treated as `VERIFIED`.
- **Timing and completion:** `operatingMs` must be positive and satisfy the
  configured `durationMinutes` (short smoke and development shifts remain
  valid; there is no hardcoded six-hour minimum). Live timestamps, `elapsedMs`,
  stage durations and `nextDueMs` must agree with serial execution. At most
  `ceil(durationMinutes / intervalMinutes)` complete rounds can start. Slow
  work can mean fewer rounds, and a final admitted round can finish late.
  Operating time before and after final admission must fit those wall-clock
  windows within one second. Recovery downtime does not count as operation.
  Offline tests use virtual clocks and cannot establish release readiness.

Git-bound summaries must supply the current counters, coverage and job ID
lists. Contradictions prevent `READY`; an unreadable or structurally invalid
summary can instead fail the CLI check (exit 64). This checks consistency of
one public summary. It does not authenticate the ledger, open referenced
receipts or rerun verification.

**Fresh checkout compatibility and permissions:** Git checkouts create normal
`0755` directories and `0644` files. Read-only inspection via `readWorkflow()`
accepts owned published `runs/nightshift/<id>/` directories with `0755` (or
`0700`) and owned regular `summary.json` files with `0644` (or `0600`), while
rejecting group/world-writable modes (`0775`/`0664` and looser), symlinks,
ownership mismatches and path traversal. New runtime shifts created beneath a
`0755` `runs/nightshift/` parent receive fresh owner-only `0700` directories;
existing `0755` historical directories are never rewritten, `chmod`-ed or used
as writable runtime destinations. `.omega/`, checkpoints, locks,
`quality-reports/` and new runtime evidence always require owner-only
`0700`/`0600` permissions.

**Historical evidence limitations:** historical summaries predating M6 remain
readable without Git revision binding (and pre-coverage summaries without
`coverage`, `byTarget`, `jsonRetries`, `verifiedMutations` or `unresolved` remain
readable). The report uses available jobs, trials and verification receipts;
it never invents a missing revision or counts an unsupported claim as verified.
Without `gitAtStart`, `revision` and `cleanStart` are `null`. Even a consistent
ledger then requires `NEEDS_REVIEW` or, for a failed gate or workflow, `BLOCKED`.
A post-run check is not a historical Cloud scan.

### What the exit code means

| Exit | Quality status | Interpretation / action |
| ---: | --- | --- |
| 0 | `PASSED` | Cloud `OK` for this exact HEAD. Check `readiness` separately. |
| 1 | `FAILED` | Matching gate failed. Address the reported conditions and reanalyze. |
| 2 | `PENDING` | No completed main analysis yet. Check again later. |
| 3 | `STALE` | Latest analyzed SHA differs. Wait for the expected main commit. |
| 4 | `UNAVAILABLE` | HTTP, authentication, network or timeout error. Check access and rate limits. |
| 5 | `UNKNOWN` | Missing revision, invalid payload, undecided gate, changing HEAD or analysis. Recheck. |
| 64 | CLI error | Check arguments, completed shift evidence and output permissions. |

The client reads the [latest main analysis](https://api-docs.sonarsource.com/content/cloud/v1/openapi/apiproject_analyses/api_project_analyses_search),
requests the [gate by analysis ID](https://api-docs.sonarsource.com/content/cloud/v1/openapi/apiqualitygates/api_qualitygates_project_status),
reads [main-branch measures](https://api-docs.sonarsource.com/content/cloud/v1/openapi/apimeasures/api_measures_component)
and rechecks the analysis and local Git state. It discards mixed observations.
Measures are branch-scoped, **not** pinned to the analysis. Missing metrics are
`null`, not zero; `availableMetrics` lists actual values. Ratings 1–5 render as
A–E. Dirty tracked, staged or untracked files are reported separately and are
not assessed by the gate. This requires POSIX and `/usr/bin/git`. The check
cannot tell whether a newer scan is queued, or validate changes made after it.

New live shifts check once at completion and save a **Code Quality and Release
Readiness** section and `summary.json.codeQuality`. Offline shifts,
`nightshift:status` and report rendering never request Cloud data. The [v1 JSON contract](docs/quality-v1.schema.json)
applies to that object when present, CLI JSON and supplemental JSON.

- `BLOCKED`: a failed gate/condition or workflow failure needs remediation.
- `READY`: a genuine `PASSED` gate (`OK`, zero failed conditions), exact
  matching Git revision, clean working tree, matching clean-start workflow
  revision, complete and internally consistent live workflow evidence, zero
  workflow failures and no unresolved survivors, verified gaps, inconclusive
  mutations or outstanding verifications. Human review is still required. The
  gate does not prove mutation coverage.
- `NEEDS_REVIEW`: everything else, including a standalone pass, dirty tree,
  unknown shift revision, historical summaries without Git binding, or
  malformed/incomplete evidence. No automatic merge, deployment or test
  installation follows any decision.

Only HTTPS GETs to the fixed Cloud host are used, with redirects rejected,
5 seconds per attempt, a 512 KiB response limit and at most one retry after
one second for transient failures. Longer `Retry-After` delays are left to the
caller. Reports contain selected fields and safe error codes, not response
bodies, credentials, prompts, source, private checkpoints or request headers.
Review project, revision and shift identifiers before sharing. The integration
does not trigger scans, upload coverage or change quality rules or gates.

## Dashboard operation and evidence boundary

Unlike `dashboard:judge`, the following developer commands **never** fall back
to the bundled archive. A fresh checkout has only the public log, not a full
local shift directory: discovery counts it as incomplete and cannot display a
local shift. Use `npm run dashboard:judge` for the reviewed snapshot. Follow
[Setup](#setup) for Python-backed source metadata.

```sh
# Development: watch UI builds and serve local evidence. Stop with Ctrl-C.
npm run dashboard:dev
# Build UI assets only; preview reads local evidence at startup.
npm run dashboard:build
npm run dashboard:preview
# Stop with Ctrl-C before starting another server on the same port.
# With a completed run available, enter its 32-character lowercase hex ID:
read -r SHIFT_ID
npm run dashboard:export -- --shift "$SHIFT_ID"
npm run dashboard:preview -- --shift "$SHIFT_ID"
```

Both servers default to all valid completed shifts, newest first. Repeat
`--shift ID` to restrict the server or export to several IDs. A bad explicit
selection fails; discovery omits invalid shifts and counts rejections. The
browser shift selector picks from the in-memory snapshot, not arbitrary paths.
The reload button reloads that snapshot. Restart the process to pick up new
evidence. Development watches UI builds; reload after a rebuild. Production
assets live under ignored `dashboard/ui/dist/`. The optional export atomically
replaces only `dashboard/snapshots/evidence.json` (private, ignored, version 1).
It is for inspection or controlled transfer; the servers never trust an old
export as their input.

- `dashboard/project.ts` reuses `agents/workflowEvidence.ts` to reconcile
  `runs/nightshift/<shift-id>/summary.json` against job identities, target and
  trial counts, timings, reservations and verdicts. Live-origin **Completed** is
  history, not a running agent. Offline tests cannot establish live completion.
  `events.jsonl` in that directory supplies timestamped stages; absent logs are
  labeled unavailable, malformed or inconsistent logs reject the selection.
  Operating time includes idle waits, **not** just model inference. Elapsed time
  can also include downtime. Reservations are not successful response counts.
- Each mutation ID is one identity; later observations measure stability. A
  survivor passed at least once, not necessarily on every round. Verified gaps
  require recorded verification; other survivors are leads, not defects. The
  report scores conclusive observations only, as in [scoring](#reproduce-a-mutation-experiment).
- `dashboard/details.ts` and `metadata.py` check public `runs/<report-id>/summary.json`
  and `mutations.json` against the audit digest and discovery on the catalog
  source. Python treats that source as data. Only matched IDs, locations and
  safe comparisons or operators are shown. A changed checkout, missing Python
  environment or missing audit can leave metadata unavailable. Validated public
  `reports/<application-id>/repair*.json` receipts supply actual check rows.
  Without matching details only the summary verdict is shown. Neither the
  original Markdown nor generated test code is served or installed.
- `dashboard/quality.ts` validates the embedded completion check and private
  `quality-reports/<uuid>/quality.json` supplements with Ajv, the M6 schema,
  fixed project identity, full reconciled workflow and M6 release policy. The
  newest valid matching post-run retrieval is shown separately. A passed gate
  describes its analyzed revision, not uncommitted work. Unbound historical
  shifts, unresolved findings and inconclusive trials can still require review.
  Missing coverage is not zero. For an **optional online** refresh, use
  `npm run sonar:report -- --shift "$SHIFT_ID"` as described in
  [SonarQube Cloud](#sonarqube-cloud-and-release-readiness), then restart the
  server. That CLI creates a new supplement; the dashboard never calls it.

The React UI uses local assets and text rendering, not raw report HTML. The
loopback-only server has exact GET routes for the index, icon, built JS/CSS and the
sanitized snapshot. It is not a general file server or live proxy. Use a trusted
POSIX checkout: readers require current-user ownership, reject links and group
or world writes, and require private quality directories/files (0700/0600).
Bounds include 32 MB per summary, 16 MB and 50,000 lines per timeline and 64 MB
of projected shifts. Only completed consistent ledgers are supported; no live
monitoring or private recovery reconstruction. Validation detects inconsistencies,
not forgery by someone controlling all inputs. Other local processes can access
the loopback port. Review IDs, relative locations, comparisons and revision
metadata before sharing any download. Do not expose the service externally.

## Verify locally

Full developer validation after [Setup](#setup) (offline, no model or Cloud
credentials required). For the Node-only archive review, use the judge quick start above:

```sh
git diff --check
.venv/bin/python -m pytest -q
.venv/bin/python -m ruff check .
npm run typecheck
npm run test:omega
npm run test:nightshift
npm run test:sonar  # mocked HTTP, temporary evidence directories, no credentials
npm run dashboard:check
npm run test:dashboard  # isolated temporary fixtures, no live requests
npm run dashboard:build
```

For full Python branch coverage and formatting checks:

```sh
python -m pip check
pytest --cov --cov-report=term-missing --cov-report=xml
ruff check engine tests
ruff format --check engine tests
```

The Omega tests use fresh Python reports and a test-only offline transport.
They exercise process restart, interruption during review, input isolation,
invalid evidence, private persistence and call limits without needing a key.

The pytest command measures branch coverage and writes `coverage.xml` locally.
This local file is not a Cloud coverage measurement.

## Credentials and version control

Use Git and GitHub for source control. Keep credentials in a secret manager or
local environment, never in source or `.env.example`. The template documents
reserved variable names only. Git ignores local environment files, dependencies,
checkpoints, agent state, coverage and run outputs. Ignore rules are not a secret
scanner: inspect `git status --short` and `git diff --cached` before committing.

## Tooling disclosure

Tirion is the primary coding agent. Omega is the agent runtime.
React, Vite, Lucide and local CSS/SVG power the read-only dashboard. ChatGPT assists with planning, independent review, validation
and troubleshooting. Python, pytest, pytest-cov, Pydantic and Ruff support the
deterministic engine. TypeScript uses strict checks and the official
`@future-agi/omega-core`, `@future-agi/omega-sdk` and `@future-agi/omega-memory`
packages.

## License

[MIT](LICENSE) © 2026 Aditya Rao.
