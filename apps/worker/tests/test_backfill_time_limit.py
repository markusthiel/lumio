"""
Backfill-Tasks bei erreichtem Zeitlimit (#82).

Die Backfills arbeiten viele Dateien in einem Task ab und fangen Fehler pro
Datei ab, damit eine kaputte Datei nicht den ganzen Lauf beendet. Das weiche
Zeitlimit (SoftTimeLimitExceeded) darf dabei nicht mitgeschluckt werden:
sonst läuft die Schleife bis zum harten Limit weiter und der Worker-Prozess
wird hart beendet. Der Lauf muss an der Stelle sauber abbrechen.
"""
from __future__ import annotations

import importlib
import os
import sys
import types

import pytest
from celery.exceptions import SoftTimeLimitExceeded

# Wie in test_video_logic: native Bibliotheken und Verbindungsdaten nur als
# Platzhalter, die Tests sprechen weder Datenbank noch Speicher an.
sys.modules.setdefault("pyvips", types.ModuleType("pyvips"))
sys.modules.setdefault("rawpy", types.ModuleType("rawpy"))
os.environ.setdefault("S3_ENDPOINT", "http://localhost:9000")
os.environ.setdefault("S3_BUCKET", "test")
os.environ.setdefault("S3_ACCESS_KEY", "test")
os.environ.setdefault("S3_SECRET_KEY", "test")
os.environ.setdefault("DATABASE_URL", "postgres://test:test@localhost/test")
os.environ.setdefault("REDIS_URL", "redis://localhost:6379")


# (Modul, Task, Hilfsfunktion „hat schon“, Hilfsfunktion „Dateien finden“)
CASES = [
    ("tasks.backfill_web_jpeg", "run_for_gallery", "_file_already_has_web_jpeg", "_files_needing_backfill"),
    ("tasks.backfill_video_mp4", "run_for_gallery", "_file_already_has_video_mp4", "_files_needing_backfill"),
]


@pytest.mark.parametrize("module_name,task_name,has_fn,files_fn", CASES)
def test_loop_stops_at_soft_time_limit(monkeypatch, module_name, task_name, has_fn, files_fn):
    mod = importlib.import_module(module_name)
    files = [{"id": "f1"}, {"id": "f2"}, {"id": "f3"}]

    # Dateiliste ohne Datenbank.
    monkeypatch.setattr(mod, files_fn, lambda *a, **k: files)
    monkeypatch.setattr(mod, has_fn, lambda *_: False)

    calls: list[str] = []

    def backfill_one(f):
        calls.append(f["id"])
        if f["id"] == "f2":
            raise SoftTimeLimitExceeded()

    monkeypatch.setattr(mod, "_backfill_one", backfill_one)

    task = getattr(mod, task_name)
    with pytest.raises(SoftTimeLimitExceeded):
        task("gallery-1")
    # f1 erledigt, bei f2 Limit erreicht, f3 nicht mehr angefasst.
    assert calls == ["f1", "f2"]


def test_other_errors_still_only_skip_the_file(monkeypatch):
    mod = importlib.import_module("tasks.backfill_web_jpeg")
    files = [{"id": "f1"}, {"id": "f2"}, {"id": "f3"}]
    monkeypatch.setattr(mod, "_files_needing_backfill", lambda *a, **k: files)
    monkeypatch.setattr(mod, "_file_already_has_web_jpeg", lambda *_: False)

    def backfill_one(f):
        if f["id"] == "f2":
            raise RuntimeError("kaputte Datei")

    monkeypatch.setattr(mod, "_backfill_one", backfill_one)
    res = mod.run_for_gallery("gallery-1")
    assert (res["ok"], res["failed"]) == (2, 1)
