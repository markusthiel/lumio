"""Stabile Fehler-Codes fuer Zustaende, die im Frontend sichtbar werden.

Hintergrund: Tasks schrieben bisher ``str(err)`` in Spalten wie
``zip_downloads.errorMessage``. Die API reicht diese Spalte unveraendert
weiter, und das Frontend zeigt sie an — im Fall des ZIP-Downloads sogar den
KUNDEN eines Studios, nicht nur dem Betreiber.

Das sind zwei Probleme in einem:

1. Eine rohe Exception ist nicht uebersetzbar. Sie ist auf Englisch, oft
   auf Bibliotheks-Englisch, und aendert ihren Wortlaut mit jedem
   Dependency-Update.
2. Sie plaudert. Ein botocore-Fehler nennt Bucket und Endpoint, ein OSError
   Serverpfade. Nichts davon geht Galerie-Besucher etwas an.

Deshalb: der Task schreibt einen Code, das Frontend uebersetzt ihn (Sektion
``apiError`` in den Dictionaries), und die Exception selbst geht nur ins
Log — dort steht sie vollstaendig und mit Stacktrace, wo sie hingehoert.

Neuen Code ergaenzen: hier eine Konstante anlegen, in ``classify()``
einordnen falls automatisch erkennbar, und ``apiError.<camelCase>`` in
en/de/it/fr/fi ergaenzen. Die i18n-Pruefung im Frontend meldet fehlende Keys.
"""

from __future__ import annotations

# ---------------------------------------------------------------------------
# Codes. Bewusst grob: der Nutzer soll erfahren, ob er etwas tun kann —
# nicht, welche Bibliothek intern gestolpert ist.
# ---------------------------------------------------------------------------

# Webhook deliveries. The API knows the same codes and replaces anything else
# (publicDeliveryError in apps/api/src/services/webhooks.ts).

#: Not https, or the host has no or not only public addresses.
WEBHOOK_URL_NOT_ALLOWED = "webhook_url_not_allowed"

#: No answer: refused, timeout, TLS error, ... The log has the reason.
WEBHOOK_UNREACHABLE = "webhook_unreachable"

#: The endpoint answered with a redirect, which is not followed.
WEBHOOK_REDIRECT = "webhook_redirect"

#: The endpoint answered with an error, see the HTTP status.
WEBHOOK_HTTP_ERROR = "webhook_http_error"

#: The webhook was switched off before the delivery.
WEBHOOK_INACTIVE = "webhook_inactive"


#: Keine Dateien zum Verpacken (leere Auswahl, alles zwischenzeitlich weg).
ZIP_NO_FILES = "zip_no_files"

#: Speicher-Backend nicht erreichbar oder lehnt ab (S3/MinIO).
STORAGE_UNAVAILABLE = "storage_unavailable"

#: Kein Platz mehr auf dem Arbeits-Volume des Workers.
WORKER_DISK_FULL = "worker_disk_full"

#: Alles andere. Details stehen im Log.
ZIP_BUILD_FAILED = "zip_build_failed"

#: Export eines einzelnen Galerie-Archivs fehlgeschlagen.
EXPORT_BUILD_FAILED = "export_build_failed"

#: The image or video has more pixels than the worker decodes.
IMAGE_TOO_LARGE = "image_too_large"

#: The worker process died several times while working on the file.
FILE_PROCESSING_CRASHED = "file_processing_crashed"


def classify(err: BaseException, default: str) -> str:
    """Ordnet eine Exception einem Code zu.

    Absichtlich konservativ: im Zweifel ``default``. Ein zu grober Code ist
    harmlos, ein falscher fuehrt den Nutzer in die Irre.
    """
    name = type(err).__name__
    text = str(err).lower()

    if isinstance(err, ValueError) and "no files" in text:
        return ZIP_NO_FILES

    # Speicher: botocore/boto3 werfen ClientError, EndpointConnectionError
    # usw. Wir wollen den Worker nicht an boto koppeln, nur um den Typ zu
    # pruefen — der Name reicht.
    if name in {
        "ClientError",
        "EndpointConnectionError",
        "ConnectTimeoutError",
        "ReadTimeoutError",
        "NoCredentialsError",
        "S3UploadFailedError",
    }:
        return STORAGE_UNAVAILABLE

    if isinstance(err, OSError) and getattr(err, "errno", None) == 28:
        # ENOSPC
        return WORKER_DISK_FULL

    return default
