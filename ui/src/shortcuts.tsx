import { useEffect, useRef } from "preact/hooks";

const ROWS: Array<{ group: string; items: Array<[string, string]> }> = [
  {
    group: "Anywhere",
    items: [
      ["Ctrl K / Cmd K", "Open the command palette"],
      ["?", "Show this list"],
      ["Esc", "Close a dialog or the palette"],
    ],
  },
  {
    group: "Pages",
    items: [
      ["Alt 1", "Overview"],
      ["Alt 2", "Sessions"],
      ["Alt 3", "New session"],
      ["Alt 4", "Providers"],
      ["Alt 5", "Activity"],
      ["Alt 6", "Diagnostics"],
      ["Alt 7", "Settings"],
    ],
  },
];

/** The keyboard map. Opened with ? or from the palette footer. */
export function ShortcutsSheet({ close }: { close: () => void }) {
  const boxRef = useRef<HTMLDivElement>(null);
  const restoreRef = useRef<Element | null>(null);

  useEffect(() => {
    restoreRef.current = document.activeElement;
    boxRef.current?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" || event.key === "?") {
        event.preventDefault();
        close();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      if (restoreRef.current instanceof HTMLElement) restoreRef.current.focus();
    };
  }, [close]);

  return (
    <div
      class="modal-backdrop"
      onClick={event => {
        if (event.target === event.currentTarget) close();
      }}
    >
      <div class="modal shortcuts" role="dialog" aria-modal="true" aria-labelledby="shortcuts-title" tabIndex={-1} ref={boxRef}>
        <h2 id="shortcuts-title">Keyboard</h2>
        <div class="shortcuts-grid">
          {ROWS.map(section => (
            <section key={section.group}>
              <h3>{section.group}</h3>
              <dl>
                {section.items.map(([keys, what]) => (
                  <div class="shortcut-row" key={keys}>
                    <dt><kbd class="kbd">{keys}</kbd></dt>
                    <dd>{what}</dd>
                  </div>
                ))}
              </dl>
            </section>
          ))}
        </div>
        <div class="modal-actions">
          <button class="btn sm" onClick={close}>Close</button>
        </div>
      </div>
    </div>
  );
}
