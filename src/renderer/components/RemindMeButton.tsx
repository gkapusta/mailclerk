import { useEffect, useRef, useState } from "react";
import { formatSnoozeTime } from "./SnoozeMenu";

interface RemindMeButtonProps {
  remindAt: number | null;
  onChange: (remindAt: number | null) => void;
  disabled?: boolean;
}

/** 9:00 local time, `days` days from today. */
function morningInDays(days: number): number {
  const date = new Date();
  date.setDate(date.getDate() + days);
  date.setHours(9, 0, 0, 0);
  return date.getTime();
}

const PRESETS = [
  { label: "Tomorrow", days: 1 },
  { label: "In 3 days", days: 3 },
  { label: "In 1 week", days: 7 },
];

/**
 * "Remind me if no reply": if nobody answers by the chosen time, the thread
 * comes back to the inbox. The choice is sent along with the message.
 */
export function RemindMeButton({ remindAt, onChange, disabled }: RemindMeButtonProps) {
  const [isOpen, setIsOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!isOpen) return;
    const close = (e: MouseEvent) => {
      if (e.target instanceof Node && !ref.current?.contains(e.target)) setIsOpen(false);
    };
    const escape = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setIsOpen(false);
      }
    };
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", escape, true);
    return () => {
      document.removeEventListener("mousedown", close);
      document.removeEventListener("keydown", escape, true);
    };
  }, [isOpen]);

  const pick = (value: number | null) => {
    onChange(value);
    setIsOpen(false);
  };

  return (
    <div className="relative" ref={ref}>
      <button
        onClick={() => setIsOpen(!isOpen)}
        disabled={disabled}
        className={`inline-flex items-center gap-1.5 px-2 py-1.5 text-xs font-medium rounded transition-colors disabled:opacity-50 ${
          remindAt
            ? "text-amber-700 dark:text-amber-300 bg-amber-50 dark:bg-amber-900/20 hover:bg-amber-100 dark:hover:bg-amber-900/40"
            : "text-gray-500 dark:text-gray-400 hover:text-gray-700 dark:hover:text-gray-200 hover:bg-gray-100 dark:hover:bg-gray-700"
        }`}
        title="Bring this thread back if nobody replies"
      >
        <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <path
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeWidth={2}
            d="M15 17h5l-1.405-1.405A2.032 2.032 0 0118 14.158V11a6.002 6.002 0 00-4-5.659V5a2 2 0 10-4 0v.341C7.67 6.165 6 8.388 6 11v3.159c0 .538-.214 1.055-.595 1.436L4 17h5m6 0v1a3 3 0 11-6 0v-1m6 0H9"
          />
        </svg>
        {remindAt ? `Remind ${formatSnoozeTime(remindAt)}` : "Remind me"}
      </button>

      {isOpen && (
        <div className="absolute bottom-full mb-2 left-0 w-60 bg-white dark:bg-gray-800 rounded-lg shadow-lg border border-gray-200 dark:border-gray-700 z-50 overflow-hidden">
          <div className="px-3 py-2 border-b border-gray-100 dark:border-gray-700">
            <p className="text-xs font-semibold text-gray-500 dark:text-gray-400 uppercase tracking-wide">
              Remind me if no reply
            </p>
          </div>
          <div className="py-1">
            {PRESETS.map((preset) => {
              const timestamp = morningInDays(preset.days);
              return (
                <button
                  key={preset.label}
                  onClick={() => pick(timestamp)}
                  className="w-full flex items-center justify-between px-3 py-2 text-sm hover:bg-gray-50 dark:hover:bg-gray-700/50 transition-colors"
                >
                  <span className="text-gray-900 dark:text-gray-100">{preset.label}</span>
                  <span className="text-gray-400 dark:text-gray-500 text-xs">
                    {formatSnoozeTime(timestamp)}
                  </span>
                </button>
              );
            })}
            {remindAt && (
              <button
                onClick={() => pick(null)}
                className="w-full text-left px-3 py-2 text-sm text-red-600 dark:text-red-400 hover:bg-gray-50 dark:hover:bg-gray-700/50 transition-colors"
              >
                Don't remind me
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
