#!/usr/bin/env python3
"""
Lumio Worker — fehlgeschlagene Videos neu verarbeiten

Setzt Videos mit status='failed' zurück auf 'processing' und stellt sie
erneut in die Transcoding-Queue. Die Originale bleiben unangetastet, ein
erneuter Upload ist nicht nötig. Gedacht z.B. nach einem Worker-Fix wie
#75 (10-bit-HEVC).

Aufruf:

    # Alle fehlgeschlagenen Videos aller Tenants:
    docker compose exec worker python -m reprocess_cli failed-videos

    # Nur eine Galerie:
    docker compose exec worker python -m reprocess_cli failed-videos <galleryId>

    # Nur anzeigen, nichts ändern:
    docker compose exec worker python -m reprocess_cli failed-videos --dry-run
"""
from __future__ import annotations

import sys

from db import get_conn


def main() -> int:
    args = [a for a in sys.argv[1:] if a != "--dry-run"]
    dry_run = "--dry-run" in sys.argv[1:]
    if not args or args[0] != "failed-videos" or len(args) > 2:
        print(__doc__, file=sys.stderr)
        return 2
    gallery_id = args[1] if len(args) == 2 else None

    query = (
        "SELECT id, \"originalFilename\" AS name, \"errorMessage\" AS err "
        "FROM files WHERE kind = 'video' AND status = 'failed'"
    )
    params: tuple = ()
    if gallery_id:
        query += ' AND "galleryId" = %s'
        params = (gallery_id,)
    query += ' ORDER BY "createdAt"'

    with get_conn() as conn:
        rows = conn.execute(query, params).fetchall()

    if not rows:
        print("Keine fehlgeschlagenen Videos gefunden.")
        return 0

    for r in rows:
        print(f"{r['id']}  {r['name']}  ({r['err'] or '-'})")
    if dry_run:
        print(f"{len(rows)} Video(s) — dry run, nichts geändert.")
        return 0

    # Import erst hier: die Celery-App braucht REDIS_URL usw.
    from app import app

    for r in rows:
        with get_conn() as conn:
            conn.execute(
                'UPDATE files SET status = \'processing\', "errorMessage" = NULL, '
                '"updatedAt" = NOW() WHERE id = %s AND status = \'failed\'',
                (r["id"],),
            )
        app.send_task("tasks.process_video.transcode", args=[r["id"]])
    print(f"{len(rows)} Video(s) neu eingereiht.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
