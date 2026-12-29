import { Fragment, type JSX } from "preact";
import { useEffect, useMemo, useRef, useState } from "preact/hooks";

export interface PaletteEntry {
  id: string;
  group: string;
  label: string;
  meta?: string;
  keywords?: string;
  run: () => void;
}

interface Props {
  entries: PaletteEntry[];
  close: () => void;
}

/** Ctrl/Cmd+K: type a page or session name and press Enter. */
export function CommandPalette({ entries, close }: Props) {
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const restoreRef = useRef<Element | null>(null);

  useEffect(() => {
    restoreRef.current = document.activeElement;
    inputRef.current?.focus();
    return () => {
      if (restoreRef.current instanceof HTMLElement) restoreRef.current.focus();
    };
  }, []);

  const matches = useMemo(() => filterEntries(entries, query), [entries, query]);

  useEffect(() => {
    if (active >= matches.length) setActive(0);
  }, [active, matches.length]);

  useEffect(() => {
    const option = listRef.current?.querySelector<HTMLElement>('[aria-selected="true"]');
    option?.scrollIntoView({ block: "nearest" });
  }, [active]);

  const choose = (entry: PaletteEntry | undefined) => {
    if (!entry) return;
    close();
    entry.run();
  };

  const onKeyDown = (event: JSX.TargetedKeyboardEvent<HTMLElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      close();
      return;
    }
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setActive(current => (matches.length === 0 ? 0 : (current + 1) % matches.length));
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      setActive(current => (matches.length === 0 ? 0 : (current - 1 + matches.length) % matches.length));
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      choose(matches[active]);
      return;
    }
    if (event.key === "Tab") {
      event.preventDefault();
      setActive(current =>
        matches.length === 0 ? 0 : (current + (event.shiftKey ? -1 : 1) + matches.length) % matches.length
      );
      return;
    }
    if (event.key === "?" && query === "") {
      event.preventDefault();
      globalThis.dispatchEvent(new CustomEvent("limitless:shortcuts"));
    }
  };

  const groups = groupEntries(matches);
  const optionId = (index: number) => `palette-option-${index}`;

  return (
    <div
      class="modal-backdrop palette-backdrop"
      onClick={event => {
        if (event.target === event.currentTarget) close();
      }}
    >
      <div class="palette" role="dialog" aria-modal="true" aria-label="Command palette" onKeyDown={onKeyDown}>
        <div class="palette-search">
          <svg viewBox="0 0 16 16" aria-hidden="true">
            <circle cx="7" cy="7" r="4.5" />
            <path d="M10.5 10.5 14 14" />
          </svg>
          <input
            ref={inputRef}
            value={query}
            type="text"
            placeholder="Jump to a page or session…"
            aria-label="Search pages and sessions"
            aria-controls="palette-list"
            aria-activedescendant={matches.length > 0 ? optionId(active) : undefined}
            autocomplete="off"
            spellcheck={false}
            onInput={event => {
              setQuery((event.target as HTMLInputElement).value);
              setActive(0);
            }}
          />
          <kbd class="kbd">Esc</kbd>
        </div>
        {matches.length === 0 ? (
          <p class="palette-empty">Nothing matches “{query}”.</p>
        ) : (
          <ul class="palette-list" id="palette-list" role="listbox" aria-label="Results" ref={listRef}>
            {groups.map(group => (
              <Fragment key={group.name}>
                <li class="palette-group" role="presentation">{group.name}</li>
                {group.entries.map(entry => {
                  const index = matches.indexOf(entry);
                  return (
                    <li
                      key={entry.id}
                      id={optionId(index)}
                      role="option"
                      aria-selected={index === active}
                      class={"palette-item" + (index === active ? " active" : "")}
                      onMouseMove={() => setActive(index)}
                      onClick={() => choose(entry)}
                    >
                      <span class="palette-label">{entry.label}</span>
                      {entry.meta && <span class="palette-meta">{entry.meta}</span>}
                    </li>
                  );
                })}
              </Fragment>
            ))}
          </ul>
        )}
        <div class="palette-foot">
          <span><kbd class="kbd">↑</kbd> <kbd class="kbd">↓</kbd> move</span>
          <span><kbd class="kbd">Enter</kbd> open</span>
          <span><kbd class="kbd">?</kbd> shortcuts</span>
        </div>
      </div>
    </div>
  );
}

function groupEntries(entries: PaletteEntry[]): Array<{ name: string; entries: PaletteEntry[] }> {
  const groups: Array<{ name: string; entries: PaletteEntry[] }> = [];
  for (const entry of entries) {
    const current = groups.at(-1);
    if (current && current.name === entry.group) current.entries.push(entry);
    else groups.push({ name: entry.group, entries: [entry] });
  }
  return groups;
}

function filterEntries(entries: PaletteEntry[], query: string): PaletteEntry[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return entries;
  const words = needle.split(/\s+/);
  return entries.filter(entry => {
    const haystack = `${entry.label} ${entry.group} ${entry.meta ?? ""} ${entry.keywords ?? ""}`.toLowerCase();
    return words.every(word => haystack.includes(word));
  });
}
