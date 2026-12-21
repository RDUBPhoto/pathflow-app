import type { ProjectData } from '@grapesjs/studio-sdk';

export const builtInPages = {
  home: 'Homepage', services: 'Services', builds: 'Builds', shop: 'Shop',
  product: 'Product page', header: 'Shared header', footer: 'Shared footer'
};

export const liveBlocks: Record<string, string> = {
  'hero-media': 'Homepage video', vehicle: 'Year, make and model', videos: 'YouTube videos', social: 'Follow the Build',
  shop: 'Product catalog and filters', product: 'Product details and purchase'
};

export type SeedDesign = { project: ProjectData; styles: string[]; storefrontCss: string; header: string; icons: string };
type Capture = Omit<SeedDesign, 'project'> & { markup: string; footer: string };

export function liveBlock(key: string, content = ''): string {
  const style = key === 'hero-media' ? ' style="display:contents"' : '';
  return '<div data-exodus-slot="' + key + '" data-gjs-name="' + liveBlocks[key] + '" data-gjs-droppable="false"' + style + '>' +
    (content || '<p>' + liveBlocks[key] + '</p>') + '</div>';
}

function cleanSnapshot(root: Element): string {
  const clone = root.cloneNode(true) as Element;
  for (const marker of clone.querySelectorAll<HTMLElement>('[data-exodus-slot]')) {
    const key = marker.dataset['exodusSlot'] ?? '';
    if (!Object.hasOwn(liveBlocks, key)) continue;
    const wrapper = marker.ownerDocument.createElement('div');
    const media = key === 'hero-media' ? marker.querySelector('video') : null;
    const preview = media?.poster ? '<img class="hero-media" src="' + media.getAttribute('poster') + '" alt="">' :
      marker.outerHTML.replace(/ data-exodus-slot="[^"]+"/, '');
    wrapper.innerHTML = liveBlock(key, preview);
    marker.replaceWith(wrapper.firstElementChild!);
  }
  for (const element of [clone, ...clone.querySelectorAll('*')]) {
    for (const name of element.getAttributeNames()) {
      if (/^(?:_ng|ng-|data-ng|xmlns:ns|autoplay$)/.test(name)) element.removeAttribute(name);
    }
    element.removeAttribute('tabindex');
  }
  clone.querySelectorAll('iframe, app-exodus-social, app-exodus-videos, script').forEach(element => {
    if (element.tagName === 'IFRAME') element.remove();
    else if (element.tagName === 'SCRIPT') element.remove();
    else {
      const span = clone.ownerDocument.createElement('div');
      span.replaceChildren(...element.childNodes);
      element.replaceWith(span);
    }
  });
  for (const element of clone.querySelectorAll('[data-exodus-slot] *')) {
    element.setAttribute('data-gjs-selectable', 'false');
    element.setAttribute('data-gjs-draggable', 'false');
    element.setAttribute('data-gjs-editable', 'false');
  }
  return clone.innerHTML;
}

async function capture(document: Document, screen: string, product = ''): Promise<Capture> {
  const iframe = document.createElement('iframe');
  iframe.setAttribute('aria-hidden', 'true');
  iframe.tabIndex = -1;
  iframe.style.cssText = 'position:fixed;left:-2000px;top:0;width:1440px;height:900px;border:0;pointer-events:none';
  iframe.src = '/exodus?' + new URLSearchParams({ screen, product, 'studio-source': '1' });
  document.body.append(iframe);
  try {
    for (let attempt = 0; attempt < 100; attempt++) {
      const frame = iframe.contentDocument;
      const site = frame?.querySelector('.exodus-site');
      const main = site?.querySelector('#exodus-main');
      const rendered = screen === 'product' ? !!main?.querySelector('.product-detail, .empty-results')
        : screen === 'shop' ? !!main?.querySelector('.product-card, .empty-results') : true;
      if (site && main?.firstElementChild && frame && rendered) {
        const header = site.firstElementChild!.cloneNode(true) as Element;
        const shell = frame.createElement('div');
        shell.append(header, site.querySelector('.site-header')!.cloneNode(true));
        const foot = frame.createElement('div');
        foot.append(site.querySelector('.site-footer')!.cloneNode(true));
        const styles = Array.from(frame.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]')).map(link => link.href);
        const scoped = site.getAttributeNames().find(name => name.startsWith('_ngcontent-')) ?? '';
        const storefrontCss = Array.from(frame.querySelectorAll('style')).map(style => style.textContent ?? '')
          .filter(css => scoped && css.includes(scoped))
          .join('\n')
          .replace(/\[_nghost-[^\]]+\]/g, 'body').replace(/\[_ngcontent-[^\]]+\]/g, '');
        const icons = frame.querySelector('.icon-definitions')?.outerHTML ?? '';
        return { markup: cleanSnapshot(main), header: cleanSnapshot(shell), footer: cleanSnapshot(foot), styles, storefrontCss, icons };
      }
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    throw new Error('The current website design could not be loaded. Try opening the editor again.');
  } finally {
    iframe.remove();
  }
}

export async function seedSite(document: Document, existing?: ProjectData): Promise<SeedDesign> {
  const home = await capture(document, 'home');
  const { styles, storefrontCss, header, icons } = home;
  if (existing) return { project: existing, styles, storefrontCss, header, icons };
  const catalog = await fetch('/api/exodus-storefront', { credentials: 'omit', signal: AbortSignal.timeout(6000) })
    .then(response => response.ok ? response.json() : null).catch(() => null) as { products: { id: string }[] } | null;
  const [services, builds, shop, product] = await Promise.all([
    capture(document, 'services'), capture(document, 'builds'), capture(document, 'shop'),
    capture(document, 'product', catalog?.products[0]?.id)
  ]);
  const content = {
    home: home.markup, services: services.markup, builds: builds.markup, shop: liveBlock('shop', shop.markup),
    product: liveBlock('product', product.markup), header: home.header, footer: home.footer
  };
  return {
    project: { pages: Object.entries(content).map(([id, component]) =>
      ({ id, name: builtInPages[id as keyof typeof builtInPages], component })) },
    styles, storefrontCss, header, icons
  };
}
