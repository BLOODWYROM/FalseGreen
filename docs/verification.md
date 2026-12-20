# Verification evidence contract

A `VerificationCase` is about one mutation and one generated test. Freeze the
intended `AssertionSite` before either generated run. Its `node_id` is the full
pytest node ID, including parameterization. Its `assertion_id` must identify a
unique assertion in that test, for example a source span in the unchanged test
file. Do not derive the intended site from the observed failure.

`verify` applies these rules in order. Earlier rows take precedence.

| Evidence | Verdict |
| --- | --- |
| Existing tests on the original did not pass cleanly | `BASELINE_FAILED` |
| Existing tests on the modification failed by test assertion | `ALREADY_DETECTED` |
| Existing tests on the modification otherwise did not pass cleanly | `INCONCLUSIVE` |
| Generated test failed by assertion on the original | `INVALID_TEST` |
| Generated test did not pass at the intended site on the original | `INCONCLUSIVE` |
| Generated test failed at exactly the intended assertion on the modification | `VERIFIED` |
| Anything else, including passing on both versions | `INCONCLUSIVE` |

## Runner responsibilities

The classifier consumes evidence; it does not collect or authenticate it. A
future runner must keep the environment and selected tests fixed between
versions, isolate the generated test, and observe the actual assertion on
both runs. A passing process alone cannot prove the assertion was reached.

- Use `PASSED` only for a nonempty, complete, clean run. Include the observed
  passing site for the generated test.
- Use `ASSERTION_FAILED` only for a test-body assertion. For the generated
  test, supply the failing site only if it is the sole failure. An unknown
  site cannot verify a mutation.
- Never infer an assertion from exit code 1, a substring of a traceback, or
  `AssertionError` raised by the implementation, a fixture, or a helper.
- Report skips (including expected failures), timeouts, and setup, collection,
  execution or teardown errors as `SKIPPED`, `TIMEOUT`, or `ERROR`. Use
  `OTHER_FAILURE` for mixed, empty or ambiguous results. Do not drop these
  signals when another event looks like the intended assertion.

`VerificationCase.model_validate_json` rejects malformed input, including
unknown fields and missing runs. A validation error is not a verdict. See
[the tests](../tests/test_verification.py) for executable examples.
