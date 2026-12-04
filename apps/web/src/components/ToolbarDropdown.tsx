import { useEffect, useId, useRef, useState, type ReactNode } from "react";

/**
 * Compact toolbar dropdown: summary button + panel (checkboxes / options).
 * Closes on outside click / Escape.
 */
export function ToolbarDropdown({
  label,
  summary,
  children,
  align = "left",
}: {
  label: string;
  summary: string;
  children: ReactNode;
  align?: "left" | "right";
}) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const panelId = useId();

  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => {
      const el = rootRef.current;
      if (el && e.target instanceof Node && !el.contains(e.target)) {
        setOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDoc);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDoc);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  return (
    <div
      className={`tb-drop${open ? " is-open" : ""}`}
      ref={rootRef}
      data-align={align}
    >
      <button
        type="button"
        className="tb-drop-btn"
        aria-expanded={open}
        aria-controls={panelId}
        aria-haspopup="true"
        onClick={() => setOpen((v) => !v)}
      >
        <span className="tb-drop-label">{label}</span>
        <span className="tb-drop-summary mono">{summary}</span>
        <span className="tb-drop-caret" aria-hidden>
          ▾
        </span>
      </button>
      {open ? (
        <div id={panelId} className="tb-drop-panel" role="group">
          {children}
        </div>
      ) : null}
    </div>
  );
}
