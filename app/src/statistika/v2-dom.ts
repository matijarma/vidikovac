// A small element builder for the v2 page: attributes through setAttribute,
// text through Text nodes. Nothing here parses HTML, so a name from the
// catalogue or a reason code from the Worker can never become markup.

export type Child = Node | string | number | null | undefined | false;
export type Attrs = Record<string, string | number | boolean | null | undefined>;

export function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Attrs | null = null, ...children: Child[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (attrs) {
    for (const [name, value] of Object.entries(attrs)) {
      if (value === null || value === undefined || value === false) continue;
      el.setAttribute(name, value === true ? '' : String(value));
    }
  }
  append(el, children);
  return el;
}

export function append(el: Element, children: readonly Child[]): void {
  for (const c of children) {
    if (c === null || c === undefined || c === false) continue;
    el.append(typeof c === 'number' ? String(c) : c);
  }
}

/** replaceChildren that skips absent children (null, undefined, false). */
export function fillWith(el: Element, ...children: Child[]): void {
  const nodes: (Node | string)[] = [];
  for (const c of children) if (c !== null && c !== undefined && c !== false) nodes.push(typeof c === 'number' ? String(c) : c);
  el.replaceChildren(...nodes);
}

let ids = 0;
/** A document-unique id with a readable prefix. */
export function uid(prefix: string): string {
  ids += 1;
  return `${prefix}-${ids}`;
}

export interface Column {
  label: string;
  /** Right-aligned figures. */
  numeric?: boolean;
}

export interface TableSpec {
  caption: string;
  /** A sentence under the caption, read with it. */
  note?: string;
  columns: readonly Column[];
  /** Each row: the first cell is the row header. */
  rows: readonly (readonly Child[])[];
  /** Extra row attributes, aligned with rows (data-* for tests and styling). */
  rowAttrs?: readonly (Attrs | null)[];
  className?: string;
}

/**
 * A semantic data table in a labelled, keyboard-scrollable region: caption,
 * column headers with scope, the first cell of each row a row header. Narrow
 * containers stack it into cards (statistika-v2.css), with each cell's column
 * name repeated from data-label.
 */
export function table(spec: TableSpec): HTMLElement {
  const captionId = uid('sv-cap');
  const head = h('tr', null, ...spec.columns.map((c) => h('th', { scope: 'col', class: c.numeric ? 'sv-num' : null }, c.label)));
  const body = spec.rows.map((cells, r) =>
    h(
      'tr',
      spec.rowAttrs?.[r] ?? null,
      ...cells.map((cell, i) => {
        const col = spec.columns[i]!;
        return i === 0
          ? h('th', { scope: 'row', 'data-label': col.label }, cell)
          : h('td', { class: col.numeric ? 'sv-num' : null, 'data-label': col.label }, cell);
      }),
    ),
  );
  const caption = h('caption', { id: captionId }, spec.caption, spec.note ? h('span', { class: 'sv-cap-note' }, spec.note) : null);
  return h(
    'div',
    { class: `sv-table${spec.className ? ` ${spec.className}` : ''}`, role: 'region', tabindex: 0, 'aria-labelledby': captionId },
    h('table', null, caption, h('thead', null, head), h('tbody', null, ...body)),
  );
}
