/**
 * Vorschaubild einer Kunden-Markierung für die Kommentar-Mail.
 *
 * Der Worker (tasks/render_comment_snapshot.py) zeichnet die Striche auf
 * das Standbild (Foto: Web-Rendition, Video: Frame an der markierten
 * Sekunde) und legt das JPEG für ein paar Minuten in Redis ab. Wir
 * warten hier kurz darauf. Kommt nichts (Worker ausgelastet, Fehler,
 * leerer Wert als Fehlersignal), geht die Mail einfach ohne Bild raus.
 */
import { enqueue, Queues, queueRedis } from "./queue.js";
import { logger } from "../logger.js";

// Muss zu KEY_PREFIX in apps/worker/tasks/render_comment_snapshot.py passen.
const KEY_PREFIX = "lumio:comment_snapshot:";
const WAIT_MS = 30_000;
const POLL_MS = 750;

export async function renderCommentSnapshot(
  commentId: string,
  opts: { waitMs?: number; pollMs?: number } = {}
): Promise<Buffer | null> {
  const waitMs = opts.waitMs ?? WAIT_MS;
  const pollMs = opts.pollMs ?? POLL_MS;
  const key = KEY_PREFIX + commentId;
  try {
    await enqueue(Queues.FILE_PROCESSING, {
      type: "render_comment_snapshot",
      commentId,
    });
    const r = queueRedis();
    const deadline = Date.now() + waitMs;
    while (Date.now() < deadline) {
      const buf = await r.getBuffer(key);
      if (buf !== null) {
        // Einmal gebraucht — gleich wieder weg.
        void r.del(key).catch(() => {});
        return buf.length > 0 ? buf : null;
      }
      await new Promise((res) => setTimeout(res, pollMs));
    }
    logger.info({ commentId }, "comment snapshot timed out, mail without image");
  } catch (err) {
    logger.warn({ err, commentId }, "comment snapshot failed");
  }
  return null;
}
