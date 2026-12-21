// Offline process fixture. This never invokes Tirion or a model provider.
import { readFileSync, readdirSync, writeFileSync } from "node:fs";

const [scenario, ...flags] = process.argv.slice(2);
const input = readFileSync(0, "utf8");
const valid = `from pathlib import Path
from engine.isolation import validate_selection

def test_regression(tmp_path):
    (tmp_path / "demo.py").touch()
    (tmp_path / "tests").mkdir()
    (tmp_path / "tests/test_demo.py").touch()
    try:
        validate_selection(tmp_path, Path("demo.py"), Path("tests/test_demo.py"))
    except ValueError:
        actual = "ValueError"
    else:
        actual = "accepted"
    assert actual == "accepted"
`;
if (readdirSync(".").length || process.env.OMEGA_API_KEY || process.env.UNRELATED_MARKER
    || !input.includes("validate_selection(root:") || !input.includes('"inputs":["demo.py",')
    || /INCONCLUSIVE|SURVIVED|VERIFIED|mutated_generated|prior result|SCOUT_PRIVATE/.test(input)
    || /SCOUT_PRIVATE|mutation|replacement_operator|original_operator|[a-f0-9]{20}/.test(input)
    || !flags.includes("fail-on-ask") || !flags.includes("--deny-tool") || !flags.includes("--prompt")) {
  process.exit(2);
}
switch (scenario) {
  case "failure":
    console.error("WORKER_PRIVATE");
    process.exit(1);
    break;
  case "timeout":
    setTimeout(() => process.exit(1), 30_000);
    break;
  case "files":
    writeFileSync("unexpected", "WORKER_PRIVATE");
    process.stdout.write(valid);
    break;
  case "oversize":
    process.stdout.write("x".repeat(20_000));
    break;
  case "directory":
  case "wrong-case":
    process.stdout.write(valid.replace('Path("tests/test_demo.py")', 'Path("tests")'));
    break;
  case "invalid":
    process.stdout.write(`import os\n${valid}`);
    break;
  case "revision":
    process.stdout.write(input.startsWith("Revision:") ? valid : "```python\n" + valid + "```\n");
    break;
  case "selection":
    process.stdout.write(input.includes('"inputs":["demo.py","tests"]')
      ? valid.replace('Path("tests/test_demo.py")', 'Path("tests")') : valid);
    break;
  case "valid":
    process.stdout.write(valid);
    break;
  default:
    process.exit(2);
}
