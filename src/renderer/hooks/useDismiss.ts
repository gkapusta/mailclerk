import { useLayoutEffect, useRef } from "react";

// Capture before the editor or inbox can interpret the same Escape.
export function useDismiss(open: boolean, close: () => void) {
  const action = useRef(close);
  action.current = close;
  useLayoutEffect(() => {
    if (!open) return;
    const previous = document.activeElement;
    const dismiss = (event: KeyboardEvent) => {
      if (
        event.key !== "Escape" ||
        event.isComposing ||
        event.defaultPrevented ||
        document.querySelector("dialog[open]")
      )
        return;
      event.preventDefault();
      event.stopPropagation();
      action.current();
    };
    window.addEventListener("keydown", dismiss, true);
    return () => {
      window.removeEventListener("keydown", dismiss, true);
      requestAnimationFrame(() => {
        if (
          document.activeElement !== document.body ||
          document.querySelector('[aria-modal="true"]:not(dialog),dialog[open]')
        )
          return;
        if (previous instanceof HTMLElement && previous.isConnected && previous !== document.body)
          previous.focus({ preventScroll: true });
        else document.querySelector<HTMLElement>(".ProseMirror")?.focus({ preventScroll: true });
      });
    };
  }, [open]);
}
