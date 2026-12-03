import { useEffect, useRef, useState } from 'react';
import { t } from '@src/ui/i18n';
import { CheckIcon, ChevronIcon } from '@src/ui/icons';

export function AgentKindMenu({
  kinds,
  value,
  onChange,
}: {
  kinds: string[];
  value: string;
  onChange: (value: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const label = t('composer.agentKind');

  useEffect(() => {
    if (!open) return;
    root.current?.querySelector<HTMLElement>('[role="menuitemradio"][aria-checked="true"]')?.focus();
    const outside = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener('pointerdown', outside);
    return () => document.removeEventListener('pointerdown', outside);
  }, [open]);

  const close = () => {
    setOpen(false);
    button.current?.focus();
  };

  return (
    <div
      ref={root}
      className="flex min-w-0 shrink"
      onBlur={event => {
        if (open && !root.current?.contains(event.relatedTarget as Node | null)) setOpen(false);
      }}>
      <button
        ref={button}
        type="button"
        aria-label={`${label}: ${value}`}
        aria-haspopup="menu"
        aria-expanded={open}
        data-label={label}
        data-value={value}
        title={label}
        className="flex min-w-0 items-center gap-1 rounded-full border border-transparent px-2 py-1 text-xs text-nb-muted hover:border-nb-border hover:text-nb-fg focus:outline-none focus-visible:ring-2 focus-visible:ring-nb-accent/40"
        onClick={() => setOpen(current => !current)}>
        <span className="truncate">{value}</span>
        <ChevronIcon size={12} className={`shrink-0 transition-transform ${open ? '-rotate-90' : 'rotate-90'}`} />
      </button>
      {open ? (
        <div
          role="menu"
          aria-label={label}
          tabIndex={-1}
          onKeyDown={event => {
            if (event.key === 'Escape') {
              event.stopPropagation();
              close();
            } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
              event.preventDefault();
              const items = [...event.currentTarget.querySelectorAll<HTMLElement>('[role="menuitemradio"]')];
              const index = items.indexOf(document.activeElement as HTMLElement);
              items[(index + (event.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length]?.focus();
            }
          }}
          className="absolute bottom-11 left-2 z-10 flex w-64 max-w-[calc(100%-1rem)] flex-col rounded-xl border border-nb-border bg-nb-bg p-1 text-xs shadow-pop">
          <div className="flex max-h-60 flex-col overflow-y-auto">
            {kinds.map(kind => (
              <button
                key={kind}
                type="button"
                role="menuitemradio"
                aria-checked={kind === value}
                tabIndex={kind === value ? 0 : -1}
                data-value={kind}
                className="flex items-center gap-2 rounded-lg px-3 py-1.5 text-left hover:bg-nb-surface focus-visible:bg-nb-surface focus-visible:outline-none"
                onClick={() => {
                  close();
                  if (kind !== value) onChange(kind);
                }}>
                <span className="min-w-0 flex-1 truncate text-nb-fg">{kind}</span>
                <CheckIcon size={14} className={kind === value ? 'text-nb-accent' : 'invisible'} />
              </button>
            ))}
          </div>
        </div>
      ) : null}
    </div>
  );
}
