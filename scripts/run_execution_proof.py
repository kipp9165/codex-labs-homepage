#!/usr/bin/env python3
"""Run the local Rust execution proof and existing repository regressions."""

from __future__ import annotations

import json
import os
import re
import subprocess
import tempfile
from datetime import datetime, timezone
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
REPORT_PATH = ROOT / "execution-bundle" / "evidence-report.json"
SUITE_ID = "codex-execution-proof-v1"
NPM = "npm.cmd" if os.name == "nt" else "npm"


def run_command(name: str, command: list[str], cwd: Path) -> dict:
    try:
        completed = subprocess.run(
            command,
            cwd=cwd,
            text=True,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            check=False,
        )
        return {
            "name": name,
            "command": command,
            "working_directory": str(cwd.relative_to(ROOT)),
            "exit_code": completed.returncode,
            "passed": completed.returncode == 0,
            "stdout": completed.stdout,
            "stderr": completed.stderr,
        }
    except OSError as error:
        return {
            "name": name,
            "command": command,
            "working_directory": str(cwd.relative_to(ROOT)),
            "exit_code": None,
            "passed": False,
            "stdout": "",
            "stderr": f"{type(error).__name__}: {error}",
        }


def parse_test_counts(results: list[dict]) -> dict:
    counts = {"passed": 0, "failed": 0, "skipped": 0}
    sources = []
    for result in results:
        output = result["stdout"] + "\n" + result["stderr"]
        if result["name"] == "rust_execution_proof":
            matches = re.findall(
                r"test result: .*?(\d+) passed; (\d+) failed; "
                r"(\d+) ignored; \d+ measured; \d+ filtered out",
                output,
            )
            if matches:
                # Rust also reports zero-test binary/doc-test harnesses.
                for passed, failed, ignored in matches:
                    counts["passed"] += int(passed)
                    counts["failed"] += int(failed)
                    counts["skipped"] += int(ignored)
                sources.append(result["name"])
        elif result["name"] == "worker_intake_tests":
            match = re.search(
                r"Tests\s+(\d+) passed(?:\s*\|\s*(\d+) failed)?"
                r"(?:\s*\|\s*(\d+) skipped)?",
                output,
            )
            if match:
                counts["passed"] += int(match.group(1))
                counts["failed"] += int(match.group(2) or 0)
                counts["skipped"] += int(match.group(3) or 0)
                sources.append(result["name"])
    return {"passed": counts["passed"], "failed": counts["failed"],
            "skipped": counts["skipped"], "reported_by": sources}


def main() -> int:
    commit_result = subprocess.run(
        ["git", "rev-parse", "HEAD"],
        cwd=ROOT,
        text=True,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        check=False,
    )
    source_commit = commit_result.stdout.strip() if commit_result.returncode == 0 else None
    results = [
        run_command(
            "rust_execution_proof",
            ["cargo", "test", "--", "--test-threads=1"],
            ROOT,
        ),
        run_command("root_regression_tests", [NPM, "test"], ROOT),
        run_command(
            "worker_intake_tests",
            [NPM, "test", "--", "--run"],
            ROOT / "worker-intake",
        ),
    ]

    proof_json = None
    proof_error = None
    with tempfile.TemporaryDirectory(prefix="codex-execution-proof-") as temp_dir:
        proof_path = Path(temp_dir) / "execution-proof.json"
        proof_result = run_command(
            "execution_proof_demo",
            ["cargo", "run", "--quiet", "--", "execution-proof", str(proof_path)],
            ROOT,
        )
        results.append(proof_result)
        if proof_result["passed"]:
            try:
                proof_json = json.loads(proof_path.read_text(encoding="utf-8"))
            except (OSError, json.JSONDecodeError) as error:
                proof_error = f"{type(error).__name__}: {error}"

    counts = parse_test_counts(results)
    failures = [
        {
            "name": result["name"],
            "command": result["command"],
            "exit_code": result["exit_code"],
            "stdout": result["stdout"],
            "stderr": result["stderr"],
        }
        for result in results
        if not result["passed"]
    ]
    if not source_commit:
        failures.append(
            {"name": "source_commit", "stderr": commit_result.stderr}
        )
    if proof_error:
        failures.append({"name": "execution_proof_report", "stderr": proof_error})
    if counts["failed"] > 0:
        failures.append({"name": "test_counts", "stderr": "One or more tests failed."})

    report = {
        "report_version": 1,
        "suite_identifier": SUITE_ID,
        "source_commit": source_commit,
        "test_execution_timestamp": datetime.now(timezone.utc).isoformat(),
        "status": "PASS" if not failures and counts["passed"] > 0 else "FAIL",
        "test_counts": counts,
        "commands": results,
        "governance_decisions": (
            proof_json.get("decisions", []) if proof_json else []
        ),
        "execution_outcomes": proof_json.get("outcomes", []) if proof_json else [],
        "execution_evidence": proof_json,
        "failure_details": failures,
        "reproduction_command": "python scripts/run_execution_proof.py",
        "evidence_integrity": {
            "decision_record_hashes": "SHA-256 over deterministic serialized decision records",
            "limitation": (
                "Hashes detect changes only when compared with a separately retained "
                "trusted copy; this local report is not signed, externally timestamped, "
                "or independently verified."
            ),
        },
    }

    REPORT_PATH.parent.mkdir(parents=True, exist_ok=True)
    temporary_report = REPORT_PATH.with_suffix(".json.tmp")
    temporary_report.write_text(
        json.dumps(report, indent=2, sort_keys=True) + os.linesep,
        encoding="utf-8",
    )
    temporary_report.replace(REPORT_PATH)
    print(f"{report['status']}: execution proof suite {SUITE_ID}")
    print(
        "Tests: "
        f"{counts['passed']} passed, {counts['failed']} failed, "
        f"{counts['skipped']} skipped"
    )
    for result in results:
        print(f"{'PASS' if result['passed'] else 'FAIL'}: {result['name']}")
    print(f"Evidence report: {REPORT_PATH}")
    return 0 if report["status"] == "PASS" else 1


if __name__ == "__main__":
    raise SystemExit(main())
