"""
Lumio Worker — Encoder-Profil-Auswahl

Wählt Hardware- oder Software-Encoding für den HLS-Transcoder.
Konfiguration via Env-Variable LUMIO_HW_ENCODER:

  auto       — versucht NVENC, dann QSV, dann VAAPI, fällt sonst auf libx264
               zurück (default, fail-safe)
  nvenc      — NVIDIA GPU (Quadro/RTX/etc., braucht --gpus all am Container)
  qsv        — Intel QuickSync (Linux mit /dev/dri/renderD128 durchgereicht)
  vaapi      — VA-API (AMD oder Intel, ebenfalls /dev/dri/renderD128)
  software   — explizit libx264, kein Probing

Pro Variante (verschiedene HLS-Stufen) werden die richtigen Codec-Args
plus Preset/Bitrate-Args generiert. Die ffmpeg-Befehlsstruktur bleibt
sonst gleich.

Probing passiert beim ersten Aufruf via `ffmpeg -encoders`, das Ergebnis
wird gecached — wir wollen nicht für jedes Video neu testen.
"""
from __future__ import annotations

import glob
import os
import subprocess
from dataclasses import dataclass
from pathlib import Path
from typing import Literal

import structlog

from isolation import tool_env

log = structlog.get_logger(__name__)

EncoderName = Literal["nvenc", "qsv", "vaapi", "software"]

# Welche Hardware-Encoder gibt's überhaupt im aktuellen ffmpeg-Build?
_available_encoders: set[str] | None = None


def _detect_available() -> set[str]:
    global _available_encoders
    if _available_encoders is not None:
        return _available_encoders
    try:
        out = subprocess.check_output(
            ["ffmpeg", "-hide_banner", "-encoders"],
            text=True, stderr=subprocess.DEVNULL, env=tool_env(),
            timeout=30,  # only lists the build's encoders
        )
    except Exception as err:
        log.warning("encoder.probe_failed", err=str(err))
        out = ""

    found: set[str] = set()
    if "h264_nvenc" in out:
        found.add("nvenc")
    if "h264_qsv" in out:
        found.add("qsv")
    if "h264_vaapi" in out:
        found.add("vaapi")
    # libx264 ist quasi immer drin, aber sicherheitshalber prüfen
    if "libx264" in out:
        found.add("software")

    _available_encoders = found
    log.info("encoder.detected", available=sorted(found))
    return found


RENDER_DEVICE = Path("/dev/dri/renderD128")
_render_access_warned = False


def _render_device_present() -> bool:
    """VAAPI und QSV brauchen ein /dev/dri/renderD128-Device. Nur wenn das
    durchgereicht ist, ist HW-Encoding sinnvoll — auch wenn libavcodec den
    Encoder im Build hat.

    Present is not enough: the worker runs unprivileged, and without the
    host's render group (group_add) ffmpeg cannot open the device, so every
    hardware encode would fail. In that case fall back to software and say
    why, once per process."""
    global _render_access_warned
    if not RENDER_DEVICE.exists():
        return False
    if os.access(RENDER_DEVICE, os.R_OK | os.W_OK):
        return True
    if not _render_access_warned:
        _render_access_warned = True
        log.warning("encoder.render_device_inaccessible",
                    device=str(RENDER_DEVICE), uid=os.getuid(),
                    groups=os.getgroups(),
                    hint="add the host's render group to the worker "
                         "(group_add)")
    return False


# Rückwärtskompatibler Alias (wird ggf. anderswo importiert).
_vaapi_device_present = _render_device_present


def _nvidia_device_present() -> bool:
    """NVENC braucht eine echte NVIDIA-GPU im Container (Start mit --gpus all).

    WICHTIG: Das Debian/Ubuntu-ffmpeg listet h264_nvenc IMMER in
    `ffmpeg -encoders`, weil der Encoder zur Laufzeit per dlopen geladen wird.
    Die Encoder-Liste allein sagt also NICHTS darüber aus, ob eine GPU da ist.
    Ohne diesen Device-Check würde 'auto' auf einer CPU-only-Maschine NVENC
    wählen und jedes Video-Encoding scheitern."""
    if Path("/dev/nvidiactl").exists():
        return True
    return bool(glob.glob("/dev/nvidia[0-9]*"))


@dataclass(frozen=True)
class EncoderProfile:
    """Fertige ffmpeg-Argumente für genau eine HLS-Variante."""
    name: EncoderName
    codec: str                # 'libx264' | 'h264_nvenc' | ...
    preset: str               # 'veryfast' bei libx264, 'p4' bei NVENC, ...
    extra_input_args: list[str]   # vor '-i', z.B. VAAPI-Init
    extra_video_args: list[str]   # nach -c:v, vor -map, z.B. -hwaccel-Filter


def select_encoder() -> EncoderName:
    """Welcher Encoder wird verwendet? Cached über den Process-Lifetime."""
    requested = (os.environ.get("LUMIO_HW_ENCODER") or "auto").lower()
    available = _detect_available()

    if requested == "software":
        return "software"

    # Explizit angefragt? Dann nur nutzen, wenn Encoder UND Device da sind —
    # sonst fail-safe auf Software, statt zur Laufzeit hart zu scheitern.
    if requested == "nvenc":
        if "nvenc" in available and _nvidia_device_present():
            return "nvenc"
        log.warning("encoder.requested_unavailable", requested="nvenc",
                 reason="device_or_codec_missing", fallback="software")
        return "software"

    if requested == "qsv":
        if "qsv" in available and _render_device_present():
            return "qsv"
        log.warning("encoder.requested_unavailable", requested="qsv",
                 reason="device_or_codec_missing", fallback="software")
        return "software"

    if requested == "vaapi":
        if "vaapi" in available and _render_device_present():
            return "vaapi"
        log.warning("encoder.requested_unavailable", requested="vaapi",
                 reason="device_or_codec_missing", fallback="software")
        return "software"

    # 'auto': probieren in Reihenfolge — jeweils nur, wenn auch ein passendes
    # Device vorhanden ist. Encoder-Liste allein genügt NICHT (s. oben).
    if "nvenc" in available and _nvidia_device_present():
        return "nvenc"
    if "qsv" in available and _render_device_present():
        return "qsv"
    if "vaapi" in available and _render_device_present():
        return "vaapi"
    return "software"


def profile_for(variant_height: int) -> EncoderProfile:
    """Gibt das Encoder-Profil zurück. variant_height ist die HLS-Stufe
    (480/720/1080/2160) — manche Encoder profitieren von stufenspezifischen
    Presets, derzeit nutzen wir das aber nicht."""
    _ = variant_height  # reserviert für künftige Tuning-Logik
    name = select_encoder()

    if name == "nvenc":
        return EncoderProfile(
            name="nvenc",
            codec="h264_nvenc",
            # p4 = "Medium" auf der p1..p7-Skala, ähnlich libx264 'veryfast'
            preset="p4",
            extra_input_args=[],
            extra_video_args=[],
        )
    if name == "qsv":
        return EncoderProfile(
            name="qsv",
            codec="h264_qsv",
            preset="medium",
            extra_input_args=[],
            extra_video_args=[],
        )
    if name == "vaapi":
        # VAAPI braucht zusätzlich eine -vaapi_device-Angabe als Input-Arg
        # und ein hwupload+format=nv12 vor dem Scaler. Letzteres ist
        # variantenspezifisch und wird im Filter-Graph eingebaut, nicht hier.
        return EncoderProfile(
            name="vaapi",
            codec="h264_vaapi",
            preset="",  # VAAPI hat kein klassisches Preset; Quality via -qp
            extra_input_args=[
                "-vaapi_device", "/dev/dri/renderD128",
            ],
            extra_video_args=[],
        )
    # Software-Fallback
    return EncoderProfile(
        name="software",
        codec="libx264",
        preset="veryfast",
        extra_input_args=[],
        extra_video_args=[],
    )
