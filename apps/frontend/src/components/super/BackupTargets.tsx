"use client";

import { useFormat } from "@/lib/i18n";

/** One entry per backup target: worked or failed in the last run, and when it
 *  last worked. Older backup scripts report no targets, then nothing shows. */
export function BackupTargets({
  targets,
}: {
  targets: Array<{ name: string; ok: boolean; lastSuccessAt: string | null }>;
}) {
  const fmt = useFormat();
  if (targets.length === 0) return null;
  return (
    <ul className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-xs">
      {targets.map((x) => (
        <li
          key={x.name}
          className={x.ok ? "text-semantic-success" : "text-semantic-danger"}
        >
          {x.ok ? "✓" : "✗"} {x.name}
          <span className="text-ink-tertiary">
            {" · "}
            {x.lastSuccessAt
              ? new Date(x.lastSuccessAt).toLocaleString(fmt.bcp47, {
                  day: "2-digit",
                  month: "short",
                  year: "numeric",
                  hour: "2-digit",
                  minute: "2-digit",
                })
              : "–"}
          </span>
        </li>
      ))}
    </ul>
  );
}
