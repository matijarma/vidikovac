// @vitest-environment happy-dom
import { afterEach, expect, it } from 'vitest';
import { createSchemaChooser } from '../../app/src/motion/schema-chooser';
import { createDefaultI18n } from '../../app/src/i18n/create-default-i18n';

const mounted: ReturnType<typeof createSchemaChooser>[] = [];
afterEach(() => { mounted.splice(0).forEach(c => c.destroy()); document.body.replaceChildren(); });
function setup() {
  const host = document.createElement('div'), canvas = document.createElement('canvas');
  canvas.tabIndex = 0;
  canvas.getBoundingClientRect = () => ({ x: 20, y: 30, left: 20, top: 30, width: 390, height: 500 }) as DOMRect;
  host.append(canvas); document.body.append(host);
  const selected: string[] = [], i18n = createDefaultI18n('hr');
  const chooser = createSchemaChooser({ host, canvas, i18n, onSelect: id => selected.push(id) });
  mounted.push(chooser);
  const dialog = document.querySelector('dialog')!;
  const buttons = () => [...dialog.querySelectorAll<HTMLButtonElement>('button[data-vehicle]')];
  return { chooser, host, canvas, selected, i18n, dialog, buttons };
}
const choices = [{ id: 'a', text: '6, prema Črnomercu' }, { id: 'b', text: '11, prema Dubecu' }];

it('opens a labelled nonmodal fallback with stable entries and selects through the existing callback', () => {
  const h = setup();
  h.chooser.open(choices, { bottom: 200 });
  expect(h.dialog.open).toBe(true);
  expect(h.dialog.hasAttribute('aria-modal')).toBe(false);
  expect(h.dialog.querySelector('h2')!.textContent).toBe('Odaberi tramvaj');
  expect(h.dialog.style.maxHeight).toBe('284px');
  expect(h.dialog.style.top).toBe('38px');
  expect(h.buttons()[0].autofocus).toBe(true);
  const b = h.buttons()[1]; b.focus();
  h.chooser.reconcile([{ ...choices[1], text: '11, prema Dubravi' }, choices[0], { id: 'new', text: 'New' }]);
  expect(h.buttons().map(button => button.dataset.vehicle)).toEqual(['a', 'b']);
  expect(h.buttons()[1]).toBe(b);
  expect(document.activeElement).toBe(b);
  b.click();
  expect(h.selected).toEqual(['b']);
  expect(h.dialog.open).toBe(false);
  expect(document.activeElement).toBe(h.canvas);
});

it('reconciles disappearing vehicles without stranding focus and dismisses when all are gone', () => {
  const h = setup(); h.chooser.open(choices, {}); h.buttons()[0].focus();
  h.chooser.reconcile([choices[1]]);
  expect(h.buttons()).toHaveLength(1);
  expect(document.activeElement).toBe(h.buttons()[0]);
  h.chooser.reconcile([]);
  expect(h.chooser.isOpen()).toBe(false);
  expect(document.activeElement).toBe(h.canvas);
  expect(h.selected).toEqual([]);
});

it('dismisses on Escape and outside interaction, updates locale, and leaves no panel on destruction', () => {
  const h = setup(); h.chooser.open(choices, {});
  h.i18n.setLocale('en'); h.chooser.locale();
  expect(h.dialog.querySelector('h2')!.textContent).toBe('Choose a tram');
  h.buttons()[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  expect(h.dialog.open).toBe(false);
  h.chooser.open(choices, {});
  h.canvas.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
  expect(h.dialog.open).toBe(false);
  h.chooser.open(choices, {}); h.chooser.destroy();
  expect(h.dialog.isConnected).toBe(false);
});

it('ignores a previous close event delivered after the fallback has reopened', () => {
  const h = setup();
  h.chooser.open(choices, {}); h.chooser.close(); h.chooser.open(choices, {});
  h.dialog.dispatchEvent(new Event('close'));
  expect(h.chooser.isOpen()).toBe(true);
  h.buttons()[1].click();
  expect(h.selected).toEqual(['b']);
  expect(h.dialog.open).toBe(false);
});

it('keeps the choice connected while its dashboard reparents the map', () => {
  const h = setup(); h.chooser.open(choices, {}); h.buttons()[0].focus();
  h.host.remove();
  expect(h.dialog.isConnected).toBe(true);
  expect(document.activeElement).toBe(h.buttons()[0]);
  document.body.append(h.host);
  h.buttons()[0].click();
  expect(h.selected).toEqual(['a']);
  expect(h.dialog.open).toBe(false);
});
