# FalseGreen | Morning report

**22 December 2026 · 259 of 259 jobs completed · 1 verified test gap · 13 unresolved mutations**

## Add a test for selecting a single Python file

The existing test passes a **directory** to [`validate_selection`](../../../engine/isolation.py#L68). Python skips the file extension check for directories. That let a change from `tests.suffix != ".py"` to `tests.suffix == ".py"` slip through.

The first proposed test also used a directory. The second selected **one Python test file**. The original code accepted it and the changed code rejected it. The verifier reproduced the result three times.

| Test case | Original code | Changed code |
| --- | --- | --- |
| Existing directory test | Pass | Pass |
| First proposal, another directory | Pass | Pass |
| Second proposal, individual Python file | Pass | Fails at the intended assertion |

**Next step:** Review the single-file assertion for inclusion in [the isolation tests](../../../tests/test_isolation.py#L8). Keep the directory case too. Each exercises a different path.

## Overnight results

The scheduler ran unattended for **6 hours 10 minutes**, from 21 Dec 21:23:50 to 22 Dec 03:33:51 UTC. Scheduled waits accounted for 5 hours 59 minutes 22 seconds. The shift recorded no restarts.

| Measure | Result |
| --- | --- |
| Work completed | 37 rounds across 7 targets, 0 workflow failures |
| Mutation observations | 2,183 across 59 distinct changes |
| Observation outcomes | 185 detected, 518 survived, 1,480 inconclusive |
| Distinct changes that survived at least once | 14, including the verified gap above |

**Before the next shift:** Investigate the 1,480 inconclusive observations marked `ERROR` before interpreting the detection rate. Review the 13 unresolved changes for missing assertions or equivalent behavior.

[Timestamped log · 1,309 events](./events.jsonl) · [Run evidence](../../../docs/overnight.json) · [Dashboard](https://falsegreen-neon.vercel.app/) · [SonarQube](https://sonarcloud.io/project/overview?id=BLOODWYROM_FalseGreen)

*This public summary was prepared separately from the original generated report listed in the checksum manifest. It uses the published shift evidence for `f662dddd75326b8297ffcca6efd45591`.*
