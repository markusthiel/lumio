/**
 * Auswahl-Haken als SVG — EIN Icon für alle Stellen, an denen Lumio eine
 * Auswahl zeigt (Kachel-Haken, Einzelansicht, Filter, Studio-Tabellen).
 * Kein Text-Zeichen „✓“: das sieht je nach Schrift und System anders aus
 * und sitzt nicht sauber auf der Grundlinie.
 *
 * Größe über className (Default 1em, skaliert also mit der Schrift),
 * Farbe über currentColor.
 */
export function CheckIcon({
  className = "w-[1em] h-[1em]",
  strokeWidth = 2.25,
  title,
}: {
  className?: string;
  strokeWidth?: number;
  /** Nur setzen, wenn das Icon allein steht und etwas bedeutet. */
  title?: string;
}) {
  return (
    <svg
      viewBox="0 0 16 16"
      className={`shrink-0 ${className}`}
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      role={title ? "img" : undefined}
      aria-hidden={title ? undefined : true}
      aria-label={title}
    >
      <polyline points="3 8.5 6.5 12 13 4.5" />
    </svg>
  );
}
