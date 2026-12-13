"use client";

/**
 * MetaFilter — Filter nach Format, Kamera, Objektiv und Brennweite (#91).
 *
 * Ein Button in der Werkzeugleiste über dem Raster, der ein Panel mit den
 * Werten öffnet, die in dieser Galerie tatsächlich vorkommen (mit
 * Anzahl). Gruppen ohne Daten werden ausgeblendet; Kameradaten gibt es
 * für Bilder, die der Worker seit v0.105 gelesen hat (ältere über den
 * Backfill, siehe CHANGELOG).
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { useT } from "@/lib/i18n";
import { CheckIcon } from "@/components/ui/CheckIcon";
import {
  emptyMetaFilter,
  metaFacets,
  metaFilterCount,
  type MetaFile,
  type MetaFilterState,
  type MetaGroup,
} from "@/lib/metaFilter";

const GROUPS: MetaGroup[] = ["orientation", "camera", "lens", "focal"];

export function MetaFilter({
  files,
  value,
  onChange,
}: {
  files: MetaFile[];
  value: MetaFilterState;
  onChange: (next: MetaFilterState) => void;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const facets = useMemo(() => metaFacets(files), [files]);
  const count = metaFilterCount(value);
  const hasCameraData = facets.camera.length + facets.lens.length + facets.focal.length > 0;

  useEffect(() => {
    if (!open) return;
    function onDown(e: MouseEvent) {
      if (!ref.current?.contains(e.target as Node)) setOpen(false);
    }
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") setOpen(false);
    }
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [open]);

  function toggle(group: MetaGroup, v: string) {
    const next: MetaFilterState = {
      orientation: new Set(value.orientation),
      camera: new Set(value.camera),
      lens: new Set(value.lens),
      focal: new Set(value.focal),
    };
    const set = next[group] as Set<string>;
    if (set.has(v)) set.delete(v);
    else set.add(v);
    onChange(next);
  }

  function label(group: MetaGroup, v: string): string {
    if (group === "orientation") {
      return v === "landscape"
        ? t("studio.metaLandscape")
        : v === "portrait"
          ? t("studio.metaPortrait")
          : t("studio.metaSquare");
    }
    if (group === "focal") return `${v} mm`;
    return v;
  }

  const groupTitle: Record<MetaGroup, string> = {
    orientation: t("studio.metaGroupFormat"),
    camera: t("studio.metaGroupCamera"),
    lens: t("studio.metaGroupLens"),
    focal: t("studio.metaGroupFocal"),
  };

  return (
    <div ref={ref} className="relative">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        className={`h-8 pl-2.5 pr-3 rounded-md border inline-flex items-center gap-1.5 text-ui-sm transition-colors duration-motion ${
          count > 0
            ? "border-accent text-ink-primary"
            : "border-line-subtle text-ink-secondary hover:border-line-strong hover:text-ink-primary"
        }`}
      >
        <svg
          viewBox="0 0 16 16"
          className="w-3.5 h-3.5"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.75"
          strokeLinecap="round"
          aria-hidden="true"
        >
          <path d="M2.5 4h11M4.5 8h7M6.5 12h3" />
        </svg>
        {t("studio.metaFilter")}
        {count > 0 && (
          <span className="min-w-[1.25rem] h-5 px-1 rounded-full bg-accent text-accent-contrast text-[11px] font-medium tabular-nums inline-flex items-center justify-center">
            {count}
          </span>
        )}
      </button>

      {open && (
        <div className="absolute z-30 right-0 top-full mt-1 w-80 max-h-[70vh] overflow-y-auto rounded-md border border-line-strong bg-surface-raised shadow-lg">
          {GROUPS.map((g) =>
            facets[g].length === 0 ? null : (
              <section key={g} className="px-3 py-2.5 border-b border-line-subtle last:border-b-0">
                <h3 className="text-ui-xs font-medium uppercase tracking-wider text-ink-tertiary mb-1.5">
                  {groupTitle[g]}
                </h3>
                <ul className="space-y-0.5">
                  {facets[g].map(({ value: v, count: n }) => {
                    const on = (value[g] as Set<string>).has(v);
                    return (
                      <li key={v}>
                        <button
                          type="button"
                          role="checkbox"
                          aria-checked={on}
                          onClick={() => toggle(g, v)}
                          className="w-full flex items-center gap-2 px-1.5 py-1 rounded-xs text-ui-sm text-ink-primary hover:bg-surface-sunken text-left"
                        >
                          <span
                            className={`w-4 h-4 rounded-xs border flex items-center justify-center shrink-0 transition-colors duration-motion ${
                              on
                                ? "bg-accent border-accent text-accent-contrast"
                                : "border-line-strong"
                            }`}
                          >
                            {on && <CheckIcon className="w-3 h-3" strokeWidth={2.5} />}
                          </span>
                          <span className="truncate flex-1">{label(g, v)}</span>
                          <span className="text-ui-xs text-ink-tertiary tabular-nums">{n}</span>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              </section>
            )
          )}
          {!hasCameraData && (
            <p className="px-3 py-2.5 text-ui-xs text-ink-tertiary border-t border-line-subtle">
              {t("studio.metaNoCameraData")}
            </p>
          )}
          {count > 0 && (
            <div className="px-3 py-2 border-t border-line-subtle flex justify-end">
              <button
                type="button"
                onClick={() => onChange(emptyMetaFilter())}
                className="text-ui-xs text-ink-secondary hover:text-ink-primary"
              >
                {t("studio.metaReset")}
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
