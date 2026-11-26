import { useCallback, useState } from "react";
import type React from "react";

/**
 * Turns a compose form into a drop target for files dragged in from outside
 * the app. Spread `onDragEnter` on the form's (position: relative) root and
 * render <FileDropOverlay> while `isDraggingFiles`.
 *
 * Only drags that carry files count, so dragging a recipient chip between
 * address fields or a text selection into the editor behaves as before.
 */
export function useFileDropZone() {
  const [isDraggingFiles, setIsDraggingFiles] = useState(false);
  const onDragEnter = useCallback((e: React.DragEvent) => {
    if (e.dataTransfer.types.includes("Files")) setIsDraggingFiles(true);
  }, []);
  const endDrag = useCallback(() => setIsDraggingFiles(false), []);
  return { isDraggingFiles, onDragEnter, endDrag };
}

/**
 * Covers the whole form while files are over it, so the drop lands here
 * rather than in the editor (which would inline an image). Its contents
 * ignore the pointer, so dragleave only fires on leaving the form.
 */
export function FileDropOverlay({
  onDrop,
  onLeave,
}: {
  onDrop: (files: File[]) => void;
  onLeave: () => void;
}) {
  return (
    <div
      className="absolute inset-0 z-20 flex items-center justify-center rounded-lg border-2 border-dashed border-blue-400 bg-blue-50/90 dark:bg-blue-950/80"
      onDragOver={(e) => {
        e.preventDefault();
        e.dataTransfer.dropEffect = "copy";
      }}
      onDragLeave={onLeave}
      onDrop={(e) => {
        e.preventDefault();
        onLeave();
        onDrop(Array.from(e.dataTransfer.files));
      }}
    >
      <span className="pointer-events-none text-sm font-medium text-blue-700 dark:text-blue-300">
        Drop files to attach
      </span>
    </div>
  );
}
