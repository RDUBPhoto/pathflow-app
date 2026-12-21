import { ApplicationRef, Directive, ElementRef, EmbeddedViewRef, HostListener, TemplateRef, effect, inject, input, output, untracked } from '@angular/core';
import DOMPurify from 'dompurify';

export type SitePage = { key: string; title: string; html: string; css: string };
export type PublishedSite = { page: SitePage | null; header: SitePage | null; footer: SitePage | null };
export type SiteBlocks = Record<string, TemplateRef<unknown> | undefined>;

export function scopeSiteCss(css: string, scope: string): string {
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(css);
  const render = (rules: CSSRuleList): string => Array.from(rules).map(rule => {
    if (rule instanceof CSSStyleRule) {
      const selectors = rule.selectorText.split(/,(?![^()\[\]]*[)\]])/g).map(selector => {
        const text = selector.trim();
        const root = /^(?:html|body|:root)(?=$|[\s.:#\[])/.test(text);
        return root ? text.replace(/^(?:html|body|:root)/, scope) : scope + ' ' + text;
      });
      const declarations = Array.from(rule.style).filter(name => !name.startsWith('--'))
        .filter(name => !/url\(\s*['"]?(?!https?:\/\/|\/(?!\/)|#|data:image\/)/i.test(rule.style.getPropertyValue(name)))
        .map(name => name + ':' + rule.style.getPropertyValue(name) + (rule.style.getPropertyPriority(name) ? '!important' : '')).join(';');
      return declarations ? selectors.join(',') + '{' + declarations + '}' : '';
    }
    if (rule instanceof CSSMediaRule || rule instanceof CSSSupportsRule) {
      return rule.cssText.slice(0, rule.cssText.indexOf('{')) + '{' + render(rule.cssRules) + '}';
    }
    return '';
  }).join('');
  return render(sheet.cssRules);
}

export function sanitizeSiteHtml(html: string): DocumentFragment {
  const content = DOMPurify.sanitize(html, {
    RETURN_DOM_FRAGMENT: true, USE_PROFILES: { html: true, svg: true }, ADD_TAGS: ['use'], ADD_ATTR: ['target'],
    FORBID_TAGS: ['style', 'iframe', 'form', 'object', 'embed', 'link', 'base', 'meta'],
    FORBID_ATTR: ['srcdoc', 'name']
  }) ?? document.createDocumentFragment();
  for (const symbol of content.querySelectorAll('use')) {
    if (!/^#ex-[a-z0-9-]+$/.test(symbol.getAttribute('href') ?? '')) symbol.remove();
    else symbol.removeAttribute('xlink:href');
  }
  for (const link of content.querySelectorAll<HTMLAnchorElement>('a[target="_blank"]')) link.rel = 'noopener noreferrer';
  return content;
}

@Directive({
  selector: '[exodusDesignedPage]',
  standalone: true,
  host: { '[style.display]': '"contents"' }
})
export class ExodusDesignedPage {
  readonly exodusDesignedPage = input.required<SitePage>();
  readonly nativeBlocks = input<SiteBlocks>({});
  readonly designAction = output<{ action: string; context: string; control: HTMLElement }>();
  private readonly host: HTMLElement = inject(ElementRef).nativeElement;
  private readonly app = inject(ApplicationRef);

  constructor() {
    effect(onCleanup => {
      const page = this.exodusDesignedPage();
      const blocks = this.nativeBlocks();
      const views = untracked(() => this.render(page, blocks));
      onCleanup(() => {
        for (const view of views) if (!view.destroyed) view.destroy();
        this.host.replaceChildren();
      });
    });
  }

  private render(page: SitePage, blocks: SiteBlocks): EmbeddedViewRef<unknown>[] {
    const scope = this.host.getAttributeNames().find(name => name.startsWith('_ngcontent-'));
    const document = this.host.ownerDocument;
    this.host.dataset['exodusDesign'] = page.key;
    const content = sanitizeSiteHtml(page.html);
    for (const element of content.querySelectorAll('*')) {
      if (scope) element.setAttribute(scope, '');
    }
    const styles = document.createElement('style');
    styles.textContent = scopeSiteCss(page.css, '[data-exodus-design="' + page.key + '"]');
    this.host.replaceChildren(styles, content);
    const views: EmbeddedViewRef<unknown>[] = [];
    const seen = new Set<string>();
    for (const marker of this.host.querySelectorAll<HTMLElement>('[data-exodus-slot]')) {
      const key = marker.dataset['exodusSlot'] ?? '';
      const template = Object.hasOwn(blocks, key) ? blocks[key] : undefined;
      marker.replaceChildren();
      if (!template || seen.has(key)) continue;
      seen.add(key);
      const view = template.createEmbeddedView({});
      this.app.attachView(view);
      view.detectChanges();
      marker.append(...view.rootNodes);
      views.push(view);
    }
    return views;
  }

  @HostListener('click', ['$event'])
  handleAction(event: MouseEvent): void {
    const control = (event.target as Element | null)?.closest<HTMLElement>('[data-exodus-action]');
    if (!control || control.closest('[data-exodus-slot]')) return;
    event.preventDefault();
    this.designAction.emit({
      action: control.dataset['exodusAction'] ?? '', context: control.dataset['exodusContext'] ?? '', control
    });
  }
}
