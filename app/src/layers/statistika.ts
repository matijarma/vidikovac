// Statistika inside the app: the same page as /statistika/, fetched the first time the tab is opened and then one element
// for the app's life, so it is where it was left when the reader comes back.
import type { LayerRenderer } from './types';
import { persistSlot } from './u-pokretu';

let host: HTMLElement | null = null, speak: ((lang: 'hr' | 'en') => void) | null = null;

export const renderStatistika: LayerRenderer = (ctx) => {
  const lang = ctx.i18n.getLocale() === 'en' ? 'en' : 'hr', section = document.createElement('section');
  section.className = 'layer-statistika';
  section.dataset.key = section.dataset.layer = 'statistika';
  // Where the app puts the focus on arrival; the page's own large heading says the rest.
  const title = document.createElement('h2');
  title.id = 'layer-title-statistika';
  title.className = 'visually-hidden';
  title.tabIndex = -1;
  title.textContent = ctx.i18n.t('layers.statistika');
  section.append(title);
  section.setAttribute('data-reconcile', '');
  if (!host) {
    const element = host = document.createElement('div');
    element.id = 'gs-in-app';
    element.className = 'gs-body gs-in-app';
    void import('../statistika/in-app').then(({ mountInApp }) => { speak = mountInApp(element, { lightweight: ctx.lightweight === true, reducedMotion: ctx.reducedMotion === true, lang }); })
      .catch(() => { if (host === element) host = null; }); // offline before the first opening: tried again at the next
  } else speak?.(lang);
  section.append(persistSlot(host));
  return section;
};
