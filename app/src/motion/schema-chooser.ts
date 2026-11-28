import type { I18n } from '../i18n/i18n';

export interface SchemaChoice { id: string; text: string }

let nextId = 0;

/** A local, nonmodal choice at the end of zoom. Entries are a snapshot of
 * the tap's candidates; motion never adds or reorders buttons under a finger. */
export function createSchemaChooser(options: {
  host: HTMLElement;
  canvas: HTMLCanvasElement;
  i18n: I18n;
  onSelect(id: string): void;
}) {
  const { host, canvas, i18n } = options, doc = host.ownerDocument;
  const dialog = doc.createElement('dialog');
  dialog.className = 'schema-chooser';
  dialog.dataset.testid = 'schema-chooser';
  const nativePopover = Boolean(doc.defaultView && 'popover' in doc.defaultView.HTMLElement.prototype
    && typeof dialog.showPopover === 'function');
  if (nativePopover) dialog.setAttribute('popover', 'auto');
  const title = doc.createElement('h2');
  title.id = `schema-chooser-title-${++nextId}`;
  dialog.setAttribute('aria-labelledby', title.id);
  const list = doc.createElement('ul');
  list.setAttribute('role', 'list'); // retain list semantics with custom styling in Safari
  const closeButton = doc.createElement('button');
  closeButton.type = 'button';
  dialog.append(title, list, closeButton);
  // The dashboard temporarily reparents its live map on a feed refresh.
  // Keep the overlay outside that subtree: disconnecting an open popover
  // would dismiss it and lose its focused control. Its box still follows
  // the canvas's uncovered area, including in the non-popover fallback.
  doc.body.append(dialog);
  let opened = false;
  const buttons = new Map<string, HTMLButtonElement>();

  function locale(): void {
    title.textContent = i18n.t('transport.schemaChooseVehicle');
    closeButton.textContent = i18n.t('common.close');
  }
  function close(): void {
    if (!opened) return;
    opened = false;
    if (nativePopover) dialog.hidePopover();
    else {
      const hadFocus = dialog.contains(doc.activeElement);
      dialog.close();
      // show() has no native invoker: the fallback restores its canvas.
      if (hadFocus && canvas.isConnected) canvas.focus({ preventScroll: true });
    }
  }
  function onKey(event: KeyboardEvent): void {
    if (!opened || event.key !== 'Escape') return;
    // Do not also clear the selected vehicle behind this panel.
    event.stopPropagation();
    if (!nativePopover) { event.preventDefault(); close(); }
  }
  function onOutside(event: PointerEvent): void {
    if (opened && !nativePopover && event.target instanceof doc.defaultView!.Node && !dialog.contains(event.target)) close();
  }
  doc.addEventListener('keydown', onKey, true);
  dialog.addEventListener('toggle', () => { if (nativePopover && !dialog.matches(':popover-open')) opened = false; });
  // A queued close event can arrive after a rapid reopen of the fallback.
  dialog.addEventListener('close', () => { if (!dialog.open) opened = false; });
  closeButton.addEventListener('click', close);
  doc.addEventListener('pointerdown', onOutside);
  locale();

  function reconcile(choices: readonly SchemaChoice[]): void {
    if (!opened) return;
    const current = new Map(choices.map(choice => [choice.id, choice.text]));
    // Close before removing the focused control, preserving native focus return.
    if (![...buttons.keys()].some(id => current.has(id))) { close(); return; }
    let lostFocus = false;
    for (const [id, button] of buttons) {
      const text = current.get(id);
      if (text === undefined) {
        lostFocus ||= doc.activeElement === button;
        button.parentElement!.remove();
        buttons.delete(id);
      } else if (button.textContent !== text) button.textContent = text;
    }
    if (lostFocus) buttons.values().next().value!.focus();
  }

  return {
    open(choices: readonly SchemaChoice[], padding: { top?: number; right?: number; bottom?: number; left?: number }): void {
      close();
      if (choices.length === 0) return;
      list.replaceChildren(); buttons.clear();
      for (const choice of choices) {
        const li = doc.createElement('li'), button = doc.createElement('button');
        button.type = 'button'; button.textContent = choice.text;
        button.dataset.vehicle = choice.id;
        button.autofocus = buttons.size === 0;
        button.addEventListener('click', () => { close(); options.onSelect(choice.id); });
        li.append(button); list.append(li); buttons.set(choice.id, button);
      }
      const r = canvas.getBoundingClientRect();
      const left = r.left + (padding.left ?? 0) + 8, top = r.top + (padding.top ?? 0) + 8;
      const width = Math.max(0, Math.min(360, r.width - (padding.left ?? 0) - (padding.right ?? 0) - 16));
      dialog.style.left = `${left}px`; dialog.style.top = `${top}px`;
      dialog.style.width = `${width}px`;
      dialog.style.maxHeight = `${Math.max(0, r.height - (padding.top ?? 0) - (padding.bottom ?? 0) - 16)}px`;
      // Native popover focus return targets the element focused at invocation.
      canvas.focus({ preventScroll: true });
      opened = true;
      if (nativePopover) dialog.showPopover();
      else dialog.show();
    },
    reconcile, close, locale, isOpen: () => opened,
    ids: (): ReadonlySet<string> => new Set(buttons.keys()),
    destroy(): void {
      close(); doc.removeEventListener('pointerdown', onOutside);
      doc.removeEventListener('keydown', onKey, true); dialog.remove();
    },
  };
}
