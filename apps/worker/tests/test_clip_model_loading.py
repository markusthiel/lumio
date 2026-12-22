"""The model cache of the ML image is writable for the worker, so also for a
decoder taken over by a crafted file. Nothing in it may run as code."""
from __future__ import annotations

import subprocess
import sys
from pathlib import Path

WORKER_DIR = Path(__file__).resolve().parent.parent

# Stand-ins: open_clip reads the model file with torch.load() if it finds no
# safetensors file, and huggingface_hub reads HF_HOME when it is imported.
_TORCH = """
import types
cuda = types.SimpleNamespace(is_available=lambda: True)
def load(*_a, **_k): print("UNPICKLED")
"""
_OPEN_CLIP = """
import os
print("HF_HOME", os.environ.get("HF_HOME"))
def create_model_and_transforms(*_a, **_k):
    import torch
    torch.load("open_clip_pytorch_model.bin", weights_only=True)
    raise RuntimeError("end of the stand-in")
"""


def test_model_files_are_never_unpickled(tmp_path):
    (tmp_path / "torch.py").write_text(_TORCH)
    (tmp_path / "open_clip.py").write_text(_OPEN_CLIP)
    code = ("import sys; sys.path[:0] = sys.argv[1:]; from ml import clip_tagger as c\n"
            "print(c.available, c._ensure_loaded())")
    out = subprocess.run(
        [sys.executable, "-c", code, str(tmp_path), str(WORKER_DIR)],
        env={"LUMIO_CLIP_ENABLED": "1", "LUMIO_MODEL_CACHE": str(tmp_path / "cache")},
        capture_output=True, text=True, check=True).stdout
    assert "UNPICKLED" not in out
    assert "safetensors" in out  # the reason is in the log
    assert "True False" in out  # no tags from CLIP, the rest goes on
    assert f"HF_HOME {tmp_path / 'cache'}" in out
