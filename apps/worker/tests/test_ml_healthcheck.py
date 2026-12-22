"""The health check of the ML image looks for the Celery process by its command
line, so its pattern has to match how entrypoint.sh starts Celery."""
from __future__ import annotations

import re
from pathlib import Path

WORKER_DIR = Path(__file__).resolve().parent.parent


def test_healthcheck_pattern_matches_the_started_command():
    dockerfile = (WORKER_DIR / "Dockerfile.ml").read_text()
    [pattern] = re.findall(r'grep -q "([^"]+)"', dockerfile)
    entrypoint = (WORKER_DIR / "entrypoint.sh").read_text()
    starts = re.findall(r"^ *(celery .*worker)\b", entrypoint, re.MULTILINE)
    assert starts
    assert all(pattern in command for command in starts)
