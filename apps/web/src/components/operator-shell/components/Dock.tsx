import type { ReactNode } from "react";
import type { SheetId } from "../types";

const ITEMS: { id: NonNullable<SheetId>; label: string; icon: ReactNode }[] = [
  {
    id: "stats",
    label: "Сводка",
    icon: (
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <path d="M5 19V10M10 19V5M15 19v-7M20 19V8" />
      </svg>
    ),
  },
  {
    id: "board",
    label: "Рынок",
    icon: (
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <path d="M4 6h16M4 12h16M4 18h10" />
      </svg>
    ),
  },
  {
    id: "routes",
    label: "Опс",
    icon: (
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <circle cx="5" cy="6" r="2.2" />
        <circle cx="19" cy="18" r="2.2" />
        <path d="M7.2 6.5h6.5a3 3 0 0 1 3 3V16" />
      </svg>
    ),
  },
  {
    id: "settings",
    label: "Настр.",
    icon: (
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <circle cx="12" cy="12" r="3" />
        <path d="M12 3.5v2.2M12 18.3v2.2M3.5 12h2.2M18.3 12h2.2M6.1 6.1l1.6 1.6M16.3 16.3l1.6 1.6M17.9 6.1l-1.6 1.6M7.7 16.3l-1.6 1.6" />
      </svg>
    ),
  },
];

export function Dock(props: {
  active: SheetId;
  onOpen: (id: NonNullable<SheetId>) => void;
  /** Subtle badge on settings when whitelist pending */
  settingsBadge?: number;
}) {
  return (
    <nav className="dock" aria-label="Разделы">
      {ITEMS.map((item) => (
        <button
          key={item.id}
          type="button"
          aria-pressed={props.active === item.id}
          onClick={() => props.onOpen(item.id)}
        >
          <span className="dock-icon">
            {item.icon}
            {item.id === "settings" && (props.settingsBadge ?? 0) > 0 ? (
              <i className="dock-badge">{props.settingsBadge}</i>
            ) : null}
          </span>
          {item.label}
        </button>
      ))}
    </nav>
  );
}
