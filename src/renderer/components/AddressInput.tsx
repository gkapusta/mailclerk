import { splitAddressList } from "../../shared/utils/address-parsing";
import { extractAddress } from "../../shared/reply-recipients";
import { useState, useCallback, useEffect, useRef, useLayoutEffect } from "react";
import type { IpcResponse, ContactSuggestion } from "../../shared/types";

interface AddressInputProps {
  label: string;
  value: string[];
  onChange: (addresses: string[]) => void;
  placeholder?: string;
  autoFocus?: boolean;
  pending?: string;
  onPending?: (field: string, value: string) => void;
  /** Map of lowercase email → display name. When provided, chips show names instead of bare emails. */
  nameMap?: Map<string, string>;
  /** Called when Tab is pressed so the parent can move focus to the next field */
  onTab?: () => void;
  /** External ref to allow parent to programmatically focus this input */
  inputRef?: React.RefObject<HTMLInputElement>;
  /** Identifier for this field (e.g., "to", "cc", "bcc") — enables drag-and-drop between fields */
  fieldId?: string;
  /** Called when a chip from another field is dropped onto this field */
  onChipDrop?: (email: string, sourceField: string) => void;
  /** Called when a chip drag starts (parent can use this to reveal hidden fields) */
  onChipDragStart?: () => void;
  /** Called when a contact is selected from autocomplete, so the parent can track the name mapping */
  onSuggestionSelected?: (suggestion: ContactSuggestion) => void;
}

export function AddressInput({
  label,
  value,
  onChange,
  placeholder,
  autoFocus,
  pending,
  onPending,
  nameMap,
  onTab,
  inputRef: externalRef,
  fieldId,
  onChipDrop,
  onChipDragStart,
  onSuggestionSelected,
}: AddressInputProps) {
  const [inputValue, setInputValue] = useState(pending ?? "");
  useLayoutEffect(() => {
    if (fieldId) onPending?.(fieldId, inputValue);
  }, [fieldId, inputValue, onPending]);
  const [suggestions, setSuggestions] = useState<ContactSuggestion[]>([]);
  const [selectedIndex, setSelectedIndex] = useState(-1);
  const [showSuggestions, setShowSuggestions] = useState(false);
  const internalRef = useRef<HTMLInputElement>(null);
  const inputRef = externalRef ?? internalRef;
  useEffect(() => {
    if (!autoFocus) return;
    const frame = requestAnimationFrame(() => inputRef.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, [autoFocus, inputRef]);
  const suggestionsRef = useRef<HTMLDivElement>(null);
  // Track when Tab navigation is handling the value, so handleBlur doesn't duplicate it
  const isTabNavigating = useRef(false);
  // Drag-and-drop state
  const [isDragOver, setIsDragOver] = useState(false);

  // Debounced contact search
  useEffect(() => {
    const trimmed = inputValue.trim();
    if (!trimmed) {
      setSuggestions([]);
      setShowSuggestions(false);
      return;
    }

    const timer = setTimeout(async () => {
      try {
        const response = (await window.api.contacts.suggest(trimmed, 8)) as IpcResponse<
          ContactSuggestion[]
        >;
        if (response.success) {
          // Filter out already-added addresses
          const filtered = response.data.filter(
            (s) => !value.some((v) => v.toLowerCase() === s.email.toLowerCase()),
          );
          setSuggestions(filtered);
          setShowSuggestions(filtered.length > 0);
          setSelectedIndex(-1);
        }
      } catch {
        // Autocomplete is non-critical
      }
    }, 150);

    return () => clearTimeout(timer);
  }, [inputValue, value]);

  // Scroll selected suggestion into view
  useEffect(() => {
    if (selectedIndex >= 0 && suggestionsRef.current) {
      const el = suggestionsRef.current.children[selectedIndex] as HTMLElement;
      el?.scrollIntoView({ block: "nearest" });
    }
  }, [selectedIndex]);

  const selectSuggestion = useCallback(
    (suggestion: ContactSuggestion, refocusInput = true) => {
      if (!value.some((v) => v.toLowerCase() === suggestion.email.toLowerCase())) {
        onChange([...value, suggestion.email]);
      }
      setInvalid(false);
      onSuggestionSelected?.(suggestion);
      setInputValue("");
      setSuggestions([]);
      setShowSuggestions(false);
      setSelectedIndex(-1);
      if (refocusInput) {
        inputRef.current?.focus();
      }
    },
    [value, onChange, inputRef, onSuggestionSelected],
  );

  const [invalid, setInvalid] = useState(false);
  const addTypedValue = useCallback(
    (text = inputValue) => {
      const entries = splitAddressList(text, true).map(extractAddress);
      const bad = entries.filter((a) => !/^[^\s@,<>]+@[^\s@,<>]+\.[^\s@,<>]+$/.test(a));
      const seen = new Set(value.map((v) => extractAddress(v).toLowerCase()));
      const next = [...value];
      for (const email of entries)
        if (!bad.includes(email) && !seen.has(email.toLowerCase())) {
          seen.add(email.toLowerCase());
          next.push(email);
        }
      if (next.length !== value.length) onChange(next);
      setInputValue(bad.join(", "));
      setInvalid(!!bad.length);
      return !bad.length;
    },
    [value, inputValue, onChange],
  );

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    // Autocomplete navigation
    if (showSuggestions && suggestions.length > 0) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setSelectedIndex((i) => Math.min(i + 1, suggestions.length - 1));
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setSelectedIndex((i) => Math.max(i - 1, 0));
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setShowSuggestions(false);
        setSelectedIndex(-1);
        return;
      }
      if ((e.key === "Enter" || (e.key === "Tab" && !e.shiftKey)) && selectedIndex >= 0) {
        const isTab = e.key === "Tab";
        if (!isTab || onTab) e.preventDefault();
        if (isTab) isTabNavigating.current = true;
        selectSuggestion(suggestions[selectedIndex], !isTab);
        if (isTab && onTab) {
          isTabNavigating.current = true;
          onTab();
        }
        return;
      }
    }

    // Default address input behavior
    if (e.key === "Enter" || e.key === "," || e.key === ";") {
      e.preventDefault();
      addTypedValue();
    } else if (e.key === "Tab" && !e.shiftKey) {
      if (!onTab) return;
      e.preventDefault();
      if (!addTypedValue()) return;
      if (onTab) {
        isTabNavigating.current = true;
        onTab();
      }
    } else if (e.key === "Backspace" && inputValue === "" && value.length > 0) {
      onChange(value.slice(0, -1));
    }
  };

  const handleRemove = (email: string) => {
    onChange(value.filter((e) => e !== email));
  };

  const handleBlur = () => {
    setShowSuggestions(false);
    setSelectedIndex(-1);
    if (!isTabNavigating.current) {
      addTypedValue();
    }
    isTabNavigating.current = false;
  };

  /** Chip text always includes the address: a name alone can hide a wrong
   *  reply target behind a familiar name. */
  const chipDisplay = (email: string): string => {
    const name = nameMap?.get(email.toLowerCase());
    return name ? `${name} <${email}>` : email;
  };

  const handleDragOver = useCallback(
    (e: React.DragEvent) => {
      if (!fieldId || !e.dataTransfer.types.includes("application/x-address-chip")) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = "move";
      setIsDragOver(true);
    },
    [fieldId],
  );

  const handleDragLeave = useCallback((e: React.DragEvent) => {
    // Only reset when leaving the container (not when entering a child)
    if (!e.currentTarget.contains(e.relatedTarget as Node)) {
      setIsDragOver(false);
    }
  }, []);

  const handleDrop = useCallback(
    (e: React.DragEvent) => {
      e.preventDefault();
      setIsDragOver(false);
      if (!fieldId || !onChipDrop) return;
      try {
        const data = JSON.parse(e.dataTransfer.getData("application/x-address-chip"));
        if (data.sourceField !== fieldId) {
          onChipDrop(data.email, data.sourceField);
        }
      } catch {
        /* invalid drag data */
      }
    },
    [fieldId, onChipDrop],
  );

  return (
    <div
      data-testid={`address-input-${label.toLowerCase()}`}
      className={`relative flex items-center gap-2 py-1.5 border-b transition-colors ${
        isDragOver
          ? "border-blue-400 dark:border-blue-500 bg-blue-50 dark:bg-blue-900/20"
          : "border-gray-200 dark:border-gray-700/50"
      }`}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      <label className="w-10 text-sm text-gray-500 dark:text-gray-400 flex-shrink-0">{label}</label>
      <div className="flex-1 flex flex-wrap items-center">
        {value.map((email, i) => {
          const text = chipDisplay(email);
          return (
            <span
              key={email}
              draggable={!!fieldId}
              onDragStart={
                fieldId
                  ? (e) => {
                      e.dataTransfer.setData(
                        "application/x-address-chip",
                        JSON.stringify({ email, sourceField: fieldId }),
                      );
                      e.dataTransfer.effectAllowed = "move";
                      onChipDragStart?.();
                    }
                  : undefined
              }
              className={`group/chip relative inline-flex items-center text-sm text-gray-900 dark:text-gray-100 whitespace-nowrap rounded-full pl-1.5 pr-5 py-0.5 -my-0.5 hover:bg-gray-200 dark:hover:bg-gray-600 transition-colors ${fieldId ? "cursor-grab active:cursor-grabbing" : ""}`}
              data-testid="address-chip"
              title={fieldId ? "Drag to move between To, Cc, Bcc" : undefined}
            >
              {text}
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  handleRemove(email);
                }}
                className="absolute right-1 top-1/2 -translate-y-1/2 text-gray-400 dark:text-gray-500 hover:text-gray-600 dark:hover:text-gray-300 opacity-0 group-hover/chip:opacity-100 z-10"
              >
                <svg className="w-3 h-3" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeWidth={2}
                    d="M6 18L18 6M6 6l12 12"
                  />
                </svg>
              </button>
              {(i < value.length - 1 || inputValue !== "") && (
                <span className="ml-0.5 text-gray-400 dark:text-gray-500 select-none group-hover/chip:invisible">
                  ·
                </span>
              )}
            </span>
          );
        })}
        <input
          ref={inputRef}
          type="text"
          value={inputValue}
          data-recipient
          aria-label={label}
          aria-invalid={invalid}
          data-autocomplete={showSuggestions && suggestions.length > 0 ? "open" : undefined}
          onPaste={(e) => {
            const text = e.clipboardData.getData("text");
            if (!/[,;\n<>]/.test(text)) return;
            e.preventDefault();
            const el = e.currentTarget;
            addTypedValue(
              inputValue.slice(0, el.selectionStart ?? 0) +
                text +
                inputValue.slice(el.selectionEnd ?? inputValue.length),
            );
          }}
          onChange={(e) => {
            setInputValue(e.target.value);
            setInvalid(false);
          }}
          onKeyDown={handleKeyDown}
          onBlur={handleBlur}
          placeholder={value.length === 0 ? placeholder : ""}
          className="flex-1 min-w-[120px] text-sm dark:text-gray-100 dark:placeholder-gray-400 bg-transparent"
          style={{ outline: "none", border: "none", boxShadow: "none" }}
        />
        {invalid && (
          <span role="alert" className="text-xs text-red-500">
            Check the email address
          </span>
        )}
      </div>

      {/* Autocomplete dropdown */}
      {showSuggestions && suggestions.length > 0 && (
        <div
          ref={suggestionsRef}
          data-testid="autocomplete-dropdown"
          className="absolute left-[calc(2.5rem+0.5rem)] top-full mt-0.5 w-[calc(100%-2.5rem-0.5rem)] bg-gray-800 border border-gray-700 rounded-lg shadow-xl shadow-black/50 max-h-60 overflow-y-auto z-50"
          onMouseDown={(e) => e.preventDefault()}
        >
          {suggestions.map((suggestion, index) => (
            <div
              key={suggestion.email}
              className={`px-4 py-2.5 cursor-pointer text-sm flex items-center justify-between gap-4 ${
                index === selectedIndex ? "bg-gray-700" : "hover:bg-gray-700/50"
              }`}
              onMouseDown={(e) => {
                e.preventDefault();
                selectSuggestion(suggestion);
              }}
              onMouseEnter={() => setSelectedIndex(index)}
              data-testid="autocomplete-suggestion"
            >
              <span className="text-gray-100 truncate">{suggestion.name || suggestion.email}</span>
              {suggestion.name && (
                <span className="text-gray-500 text-sm truncate flex-shrink-0">
                  {suggestion.email}
                </span>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
