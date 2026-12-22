"""Decoders run under the same user as the worker. They must not be able to
read the worker's secrets from the environment of another process."""
from __future__ import annotations

import ast
import os
import subprocess
import sys
from pathlib import Path

import pytest

import isolation

WORKER_DIR = Path(__file__).resolve().parent.parent
linux_only = pytest.mark.skipif(sys.platform != "linux", reason="needs /proc")


def test_tool_env_drops_secrets_and_keeps_the_rest(monkeypatch):
    secrets = {
        "DATABASE_URL": "postgres://u:p@h/d", "REDIS_URL": "redis://:p@h",
        "S3_ACCESS_KEY": "a", "S3_SECRET_KEY": "b", "S3_ENDPOINT": "c",
        "SMTP_PASSWORD": "d", "STRIPE_SECRET": "e", "API_TOKEN": "f",
    }
    kept = {"PATH": "/usr/bin", "LIBVA_DRIVER_NAME": "iHD",
            "NVIDIA_VISIBLE_DEVICES": "all", "LD_LIBRARY_PATH": "/x"}
    for name, value in {**secrets, **kept}.items():
        monkeypatch.setenv(name, value)
    env = isolation.tool_env()
    assert not set(secrets) & set(env)
    assert {k: env[k] for k in kept} == kept
    assert os.environ["DATABASE_URL"]  # the worker keeps its own


def test_every_external_program_starts_without_the_secrets():
    """ffmpeg, exiftool and pdftoppm parse uploads themselves, and their
    environment is readable for every process of the same user."""
    offenders = []
    for path in WORKER_DIR.rglob("*.py"):
        if "tests" in path.relative_to(WORKER_DIR).parts:
            continue
        for node in ast.walk(ast.parse(path.read_text(), filename=str(path))):
            if (isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute)
                    and isinstance(node.func.value, ast.Name)
                    and node.func.value.id == "subprocess"
                    and node.func.attr in {"run", "Popen", "check_output", "check_call", "call"}
                    and "env" not in {k.arg for k in node.keywords}):
                offenders.append(f"{path.relative_to(WORKER_DIR)}:{node.lineno}")
    assert offenders == []


_READ_PARENT = (
    "import os\n"
    "try: print(b'MARKER=1' in open(f'/proc/{os.getppid()}/environ','rb').read())\n"
    "except PermissionError: print('denied')\n"
)


@linux_only
@pytest.mark.parametrize(("guard", "expected"), [("", "True"),
                                                 ("isolation.make_undumpable();", "denied")])
def test_child_cannot_read_the_environment_of_an_undumpable_parent(guard, expected):
    code = (f"import subprocess, sys; sys.path.insert(0, {str(WORKER_DIR)!r}); import isolation;"
            f"{guard} subprocess.run([sys.executable, '-c', {_READ_PARENT!r}], env={{}})")
    out = subprocess.run([sys.executable, "-c", code], env={"MARKER": "1"},
                         capture_output=True, text=True, check=True).stdout
    assert out.strip() == expected


@linux_only
def test_forked_children_are_undumpable_too():
    code = (f"import ctypes, os, sys; sys.path.insert(0, {str(WORKER_DIR)!r}); import isolation\n"
            "isolation.make_undumpable()\n"
            "pid = os.fork()\n"
            "if pid == 0: print(ctypes.CDLL(None).prctl(3, 0, 0, 0, 0), flush=True); os._exit(0)\n"
            "os.waitpid(pid, 0)")
    out = subprocess.run([sys.executable, "-c", code], capture_output=True,
                         text=True, check=True).stdout
    assert out.strip() == "0"


def test_worker_and_pool_processes_are_made_undumpable():
    tree = ast.parse((WORKER_DIR / "app.py").read_text())
    calls = [n for n in ast.walk(tree) if isinstance(n, ast.Call)
             and getattr(n.func, "id", "") == "make_undumpable"]
    # Once at import (celery main process, stream consumer), once per
    # forked pool process.
    assert len(calls) == 2


@pytest.mark.parametrize(("name", "chmod"), [
    ("Dockerfile", "RUN chmod 0711 /usr/bin/tini /bin/bash"),
    ("Dockerfile.ml", "RUN chmod 0111 /usr/bin/tini /bin/bash"),
])
def test_worker_images_hide_the_environment_of_init_and_entrypoint(name, chmod):
    """tini and bash hold the container's environment and cannot call
    prctl(). A program file its user cannot read runs undumpable, but only
    when a process without CAP_DAC_OVERRIDE starts it, hence env."""
    text = (WORKER_DIR / name).read_text()
    assert chmod in text
    entrypoint = text[text.index("\nENTRYPOINT"):]
    assert '"/usr/bin/env", "/usr/bin/tini", "--"]' in entrypoint
    if name == "Dockerfile.ml":  # runs as root
        assert "--bounding-set=-dac_override,-dac_read_search" in entrypoint


def test_worker_image_has_no_code_directory_the_worker_can_write():
    """A decoder taken over by a file runs as the same user. Whatever it can
    write must not be loaded when the worker starts again."""
    text = (WORKER_DIR / "Dockerfile").read_text()
    assert "PYTHONNOUSERSITE=1" in text
    assert "--no-create-home" in text  # it would belong to the worker's user
    assert "install -d -m 0755 /home/lumio" in text


# Prints what the current user could write of the places from which the
# worker's programs load code or settings: a path itself, or, if it does not
# exist, the directory in which it could be created.
_WRITABLE_CODE = """
import os, site, sys
user = [] if sys.flags.no_user_site else [site.getusersitepackages()]
home = os.path.expanduser("~")
places = {*sys.path, *user, *os.environ["PATH"].split(":"), "/etc", sys.prefix, "/usr/lib",
          home, *(f"{home}/{n}" for n in (".aws", ".config", ".ExifTool_config", ".magic"))}
for base in [p for p in sys.path if os.path.isdir(p)]:
    places.update(os.path.join(d, n) for d, dirs, names in os.walk(base) for n in dirs + names)
for place in places:
    at = os.path.abspath(place)
    while not os.path.lexists(at):
        at = os.path.dirname(at)
    if os.access(at, os.W_OK):
        print(place)
"""


@pytest.mark.skipif(WORKER_DIR != Path("/app"), reason="only in the worker image")
def test_decoder_cannot_write_where_the_worker_loads_code_from():
    out = subprocess.run([sys.executable, "-c", _WRITABLE_CODE], cwd="/app",
                         capture_output=True, text=True, check=True).stdout
    assert out.split() == []
