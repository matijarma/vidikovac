// The GET form inside <search>. Its controls are native and labelled; their
// option lists come from the catalogue. Changing a select only rebuilds the
// selects that depend on it (a platform's lines, a line's directions); nothing
// is fetched until the reader submits.
import type { TransitCatalogueEnvelope } from '../../../shared/statistika-v2';
import type { TransitMode } from '../../../shared/transit-observations';
import { h } from './v2-dom';
import { MODE_LABEL, PROXY_LABEL } from './v2-format';
import {
  directionChoices,
  modeOptions,
  parseState,
  platformChoices,
  proxyChoices,
  routeChoices,
  type Choice,
  type Option,
  type PageState,
} from './v2-state';

export interface FormRefs {
  form: HTMLFormElement;
  view: HTMLInputElement;
  modeSlot: HTMLElement;
  platform: HTMLSelectElement;
  route: HTMLSelectElement;
  direction: HTMLSelectElement;
  proxyField: HTMLElement;
  proxy: HTMLSelectElement;
  when: HTMLElement;
  band: HTMLSelectElement;
  crossing: HTMLSelectElement;
  submit: HTMLButtonElement;
}

export function formRefs(root: ParentNode = document): FormRefs | null {
  const form = root.querySelector<HTMLFormElement>('form[data-sv="form"]');
  if (!form) return null;
  const q = <T extends Element>(sel: string): T => form.querySelector<T>(sel)!;
  return {
    form,
    view: q('input[name="prikaz"]'),
    modeSlot: q('[data-sv="mode"]'),
    platform: q('select[name="platform"]'),
    route: q('select[name="route"]'),
    direction: q('select[name="direction"]'),
    proxyField: q('[data-sv="proxy-field"]'),
    proxy: q('select[name="proxy"]'),
    when: q('[data-sv="when"]'),
    band: q('select[name="band"]'),
    crossing: q('select[name="crossing"]'),
    submit: q('button[type="submit"]'),
  };
}

function fill(select: HTMLSelectElement, options: readonly Option[], value: string | null): void {
  select.replaceChildren(...options.map((o) => h('option', { value: o.value }, o.label)));
  const keep = options.some((o) => o.value === value) ? value! : (options[0]?.value ?? '');
  select.value = keep;
}

function currentMode(refs: FormRefs): TransitMode {
  const checked = refs.modeSlot.querySelector<HTMLInputElement>('input[name="mode"]:checked') ?? refs.modeSlot.querySelector<HTMLInputElement>('input[name="mode"]');
  return checked?.value === 'bus' ? 'bus' : 'tram';
}

/** The mode control: radios when the catalogue has more than one mode, a hidden field otherwise. */
function fillModes(refs: FormRefs, catalogue: TransitCatalogueEnvelope, mode: TransitMode): void {
  const modes = modeOptions(catalogue);
  if (modes.length < 2) {
    refs.modeSlot.hidden = true;
    refs.modeSlot.replaceChildren(h('input', { type: 'hidden', name: 'mode', value: modes[0] ?? mode }));
    return;
  }
  refs.modeSlot.hidden = false;
  refs.modeSlot.replaceChildren(
    h(
      'fieldset',
      { class: 'sv-radios' },
      h('legend', null, 'Vrsta prijevoza'),
      ...modes.map((m) => h('label', { class: 'sv-radio' }, h('input', { type: 'radio', name: 'mode', value: m, checked: m === mode }), MODE_LABEL[m])),
    ),
  );
}

/** The dependent selects below the platform, rebuilt for what the form now says. */
function fillDependants(refs: FormRefs, catalogue: TransitCatalogueEnvelope, keep: Partial<Choice>): void {
  const mode = currentMode(refs);
  fill(refs.route, routeChoices(catalogue, refs.platform.value, mode), keep.route ?? refs.route.value);
  fill(refs.direction, directionChoices(catalogue, refs.platform.value, refs.route.value, mode), keep.direction !== undefined ? String(keep.direction) : refs.direction.value);
  const choice: Choice = { platform: refs.platform.value, route: refs.route.value, direction: refs.direction.value === '1' ? 1 : 0, proxy: 'arrival' };
  const proxies = proxyChoices(catalogue, choice, mode);
  fill(refs.proxy, proxies.map((p) => ({ value: p, label: PROXY_LABEL[p] })), keep.proxy ?? refs.proxy.value);
  // A choice of passage exists only where the same platform, line and direction has both cohorts.
  refs.proxyField.hidden = proxies.length < 2;
}

/** Writes a resolved state into every control. */
export function syncForm(refs: FormRefs, catalogue: TransitCatalogueEnvelope | null, state: PageState, choice: Choice | null): void {
  refs.view.value = state.view;
  for (const input of refs.form.querySelectorAll<HTMLInputElement>('input[name="days"]')) input.checked = input.value === String(state.days);
  for (const input of refs.form.querySelectorAll<HTMLInputElement>('input[name="day"]')) input.checked = input.value === state.day;
  refs.band.value = state.band;
  // The period controls belong to the measured view; in "Sada" they wait, hidden, with their values intact.
  refs.when.hidden = state.view === 'sada';
  if (!catalogue) return;
  fillModes(refs, catalogue, state.mode);
  fill(refs.platform, platformChoices(catalogue, state.mode), choice?.platform ?? null);
  fillDependants(refs, catalogue, choice ?? {});
  fill(
    refs.crossing,
    [{ value: '', label: 'Sva križanja' }, ...catalogue.crossings.map((c) => ({ value: c.id, label: c.name }))],
    state.crossing ?? '',
  );
  const usable = refs.platform.options.length > 0;
  refs.platform.disabled = !usable;
  refs.route.disabled = !usable;
  refs.direction.disabled = !usable;
}

/** Rebuilds what depends on the control that just changed; never submits. */
export function onFormChange(refs: FormRefs, catalogue: TransitCatalogueEnvelope, target: EventTarget | null): void {
  if (!(target instanceof HTMLElement)) return;
  const name = target.getAttribute('name');
  if (name === 'mode') {
    fill(refs.platform, platformChoices(catalogue, currentMode(refs)), refs.platform.value);
    fillDependants(refs, catalogue, {});
  } else if (name === 'platform') {
    fillDependants(refs, catalogue, {});
  } else if (name === 'route') {
    fillDependants(refs, catalogue, { route: refs.route.value });
  } else if (name === 'direction') {
    fillDependants(refs, catalogue, { route: refs.route.value, direction: refs.direction.value === '1' ? 1 : 0 });
  }
}

/** What the form would submit, parsed exactly as the address it becomes. */
export function readForm(refs: FormRefs): PageState {
  const q = new URLSearchParams();
  for (const [key, value] of new FormData(refs.form)) if (typeof value === 'string' && value !== '') q.append(key, value);
  return parseState(q.toString());
}
