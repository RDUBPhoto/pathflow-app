import { DOCUMENT } from '@angular/common';
import { HttpClient } from '@angular/common/http';
import { AfterViewInit, Component, DestroyRef, ElementRef, inject, signal, viewChild } from '@angular/core';
import { ActivatedRoute, Router } from '@angular/router';
import type { ProjectData } from '@grapesjs/studio-sdk';
import type { Editor } from 'grapesjs';
import { firstValueFrom } from 'rxjs';
import { storefrontOrderError } from '../../services/exodus-orders.service';
import { TrailBlock } from '../../ui/trail-loader';
import { sanitizeSiteHtml, scopeSiteCss, type SitePage } from '../exodus-website-preview/exodus-site-design';
import { builtInPages, liveBlock, liveBlocks, seedSite, type SeedDesign } from './exodus-site-editor.seed';

const keyPattern = /^[a-z][a-z0-9-]{0,47}$/;
const compactDesktopHeader = `
  @media (max-width: 1120px) {
    body[data-exodus-desktop] .header-content {
      width: calc(100% - 32px);
      flex-wrap: wrap;
      gap: 0 12px;
    }
    body[data-exodus-desktop] .primary-nav {
      position: static;
      display: flex;
      flex: 0 0 100%;
      flex-wrap: wrap;
      justify-content: center;
      order: 1;
      gap: 0 18px;
      padding: 0;
      border: 0;
    }
    body[data-exodus-desktop] .mobile-menu { display: none; }
  }
`;
type DesignAction = 'save-design' | 'publish-design' | 'rollback-design';
type DesignProject = { content: ProjectData; baseline: Record<string, string> };
type DesignState = { revision: string; published: string; previous: string };
type DesignResponse = DesignState & { licenseKey: string; draft: { project: DesignProject } | null };

@Component({
  selector: 'app-exodus-site-editor',
  standalone: true,
  host: { '[class.owner-preview-editor]': 'ownerPreview' },
  imports: [TrailBlock],
  template: `
    <ng-container [trailBlock]="loading()" trailLabel="Opening the site editor…"></ng-container>
    <header class="editor-toolbar">
      <div>
        <h2 class="mb-1">{{ previewOnly ? 'Preview editor' : 'Site editor' }}</h2>
        <p class="text-secondary mb-0">{{ previewOnly ? 'Save a draft or publish changes to the preview site.' : 'Design pages, save a draft and publish when ready.' }}</p>
      </div>
      <div class="d-flex flex-wrap gap-2">
        <button type="button" class="btn btn-outline-secondary" [disabled]="!ready()" (click)="editHeader()">Edit header</button>
        <button type="button" class="btn btn-outline-primary" [disabled]="!ready() || busy()" (click)="save('save-design')">Save draft</button>
        <button type="button" class="btn btn-primary" [disabled]="!ready() || busy()" (click)="publishOpen.set(true)">
          {{ previewOnly ? 'Publish to preview' : 'Publish website' }}
        </button>
        @if (canRollback()) {
          <button type="button" class="btn btn-outline-secondary" [disabled]="busy()" (click)="rollbackOpen.set(true)">Restore previous version</button>
        }
      </div>
    </header>
    @if (error()) { <p class="alert alert-warning" role="alert">{{ error() }}</p> }
    @if (notice()) { <p class="alert alert-success" role="status">{{ notice() }}</p> }
    @if (publishOpen() || rollbackOpen()) {
      <div class="alert alert-info d-flex align-items-center flex-wrap gap-2" role="group" aria-label="Confirm website update">
        @if (publishOpen()) {
          <span>Publish the current design to the {{ previewOnly ? 'preview site' : 'public website' }}?</span>
        } @else {
          <span>Restore the previous design on the {{ previewOnly ? 'preview site' : 'public website' }}?</span>
        }
        <button type="button" class="btn btn-sm btn-primary" (click)="confirm()">{{ publishOpen() ? 'Publish now' : 'Restore now' }}</button>
        <button type="button" class="btn btn-sm btn-outline-secondary" (click)="cancelConfirmation()">Cancel</button>
      </div>
    }
    <div #canvas class="editor-canvas" [hidden]="!ready() && !loading()"></div>
  `,
  styles: [`
    :host { display: block; }
    :host(.owner-preview-editor) {
      display: flex;
      flex-direction: column;
      height: 100dvh;
      box-sizing: border-box;
      padding: 1.25rem;
    }
    .editor-toolbar { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: .75rem; margin-bottom: 1rem; }
    .editor-canvas { height: max(520px, calc(100dvh - 245px)); min-width: 0; border: 1px solid var(--bs-border-color, #dadada); }
    :host(.owner-preview-editor) .editor-canvas { flex: 1; min-height: 0; height: auto; }
  `]
})
export default class ExodusSiteEditorComponent implements AfterViewInit {
  private readonly http = inject(HttpClient);
  private readonly document = inject(DOCUMENT);
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  readonly ownerPreview = this.route.snapshot.data['ownerPreviewEditor'] === true;
  private readonly local = ['localhost', '127.0.0.1', '[::1]'].includes(this.document.location.hostname);
  readonly previewOnly = this.ownerPreview || this.local;
  private readonly endpoint = '/api/exodus-storefront/admin';
  private readonly params = { section: this.ownerPreview ? 'editor-preview' : 'design' };
  private readonly destroy = inject(DestroyRef);
  private readonly canvas = viewChild.required<ElementRef<HTMLElement>>('canvas');
  readonly loading = signal(true);
  readonly ready = signal(false);
  readonly busy = signal(false);
  readonly canRollback = signal(false);
  readonly publishOpen = signal(false);
  readonly rollbackOpen = signal(false);
  readonly error = signal('');
  readonly notice = signal('');
  private editor?: Editor;
  private revision = '';
  private baseline: Record<string, string> = {};

  ngAfterViewInit(): void {
    void this.open();
  }

  private async open(): Promise<void> {
    try {
      const ticket = this.ownerPreview ? this.route.snapshot.fragment : null;
      if (ticket) {
        const view = this.document.defaultView;
        view?.history.replaceState(view.history.state, '', this.document.location.pathname + this.document.location.search);
        await firstValueFrom(this.http.post(this.endpoint, { action: 'sign-in', ticket }, { params: this.params }));
      }
      const state = await firstValueFrom(this.http.get<DesignResponse | { editorPreviewAvailable: true }>(this.endpoint, { params: this.params }));
      if (this.destroy.destroyed) return;
      if ('editorPreviewAvailable' in state) {
        await this.router.navigate(['/website-store/owner-preview-editor'], { replaceUrl: true });
        return;
      }
      this.setState(state);
      if (!this.local && !state.licenseKey) {
        throw new Error('Add a GrapesJS Studio license for this Pathflow domain to open the site editor.');
      }
      const [seed, studio] = await Promise.all([
        seedSite(this.document, state.draft?.project.content), import('@grapesjs/studio-sdk')
      ]);
      if (this.destroy.destroyed) return;
      const editorCss = this.document.createElement('link');
      editorCss.rel = 'stylesheet';
      editorCss.href = '/studio-sdk/style.css';
      const previewCss = URL.createObjectURL(new Blob([seed.storefrontCss], { type: 'text/css' }));
      this.document.head.append(editorCss);
      this.destroy.onDestroy(() => {
        this.editor?.destroy();
        editorCss.remove();
        URL.revokeObjectURL(previewCss);
      });
      await studio.default({
        root: this.canvas().nativeElement, licenseKey: state.licenseKey, autoHeight: false,
        gjsScript: '/studio-sdk/core/dist/grapes.min.js',
        gjsStyle: '/studio-sdk/core/dist/css/grapes.min.css',
        project: { type: 'web', default: seed.project },
        storage: {
          type: 'self', project: seed.project,
          onSave: async () => {
            if (!await this.save('save-design')) throw new Error(this.error() || 'The draft could not be saved.');
          }
        },
        gjsOptions: {
          canvas: { styles: [...seed.styles, previewCss] },
          parser: { optionsHtml: { allowScripts: false, allowUnsafeAttr: false, allowUnsafeAttrValue: false } }
        },
        blocks: {
          default: Object.entries(liveBlocks).map(([id, label]) =>
            ({ id: 'pathflow-' + id, label, category: 'Pathflow', content: liveBlock(id) }))
        },
        onReady: editor => {
          if (this.destroy.destroyed) { editor.destroy(); return; }
          this.editor = editor;
          this.installHeaderPreview(editor, seed);
          this.baseline = state.draft?.project.baseline ??
            Object.fromEntries(this.exportPages(editor).map(page => [page.key, this.signature(page)]));
          this.loading.set(false);
          this.ready.set(true);
        }
      });
    } catch (error) {
      this.error.set(error instanceof Error && error.message ? error.message : storefrontOrderError(error, 'The site editor could not be opened.'));
      this.loading.set(false);
    }
  }

  editHeader(): void {
    const header = this.editor?.Pages.get('header');
    if (header) this.editor?.Pages.select(header);
  }

  private installHeaderPreview(editor: Editor, seed: SeedDesign): void {
    const updateDevice = (frame: Document | null): void => {
      frame?.body?.toggleAttribute('data-exodus-desktop', editor.Devices.getSelected()?.getName() === 'Desktop');
    };
    const render = (frame: Document | null): void => {
      if (!frame?.body) return;
      updateDevice(frame);
      frame.querySelector('[data-exodus-editor-header]')?.remove();
      frame.querySelector('style[data-exodus-editor-header-styles]')?.remove();
      const preview = frame.createElement('div');
      preview.setAttribute('data-exodus-editor-header', '');
      preview.style.display = 'contents';
      preview.inert = true;
      preview.append(sanitizeSiteHtml(seed.icons));
      const style = frame.createElement('style');
      style.setAttribute('data-exodus-editor-header-styles', '');
      style.textContent = compactDesktopHeader;
      if (editor.Pages.getSelected()?.getId() !== 'header') {
        const component = editor.Pages.get('header')?.getMainComponent();
        preview.append(sanitizeSiteHtml(component ? editor.getHtml({ component }) : seed.header));
        if (component) {
          style.textContent += scopeSiteCss(editor.getCss({ component, onlyMatched: true }) ?? '', '[data-exodus-editor-header]');
        }
      }
      // The header preview belongs to the canvas only. Page export still uses the GrapesJS component tree.
      frame.head.append(style);
      frame.body.prepend(preview);
    };
    editor.on('canvas:frame:load:body', ({ window }: { window: Window }) => render(window.document));
    editor.on('device:select', () => updateDevice(editor.Canvas.getDocument()));
    render(editor.Canvas.getDocument());
  }

  cancelConfirmation(): void {
    this.publishOpen.set(false);
    this.rollbackOpen.set(false);
  }

  confirm(): void {
    const action = this.publishOpen() ? 'publish-design' : 'rollback-design';
    this.cancelConfirmation();
    void this.save(action);
  }

  async save(action: DesignAction): Promise<boolean> {
    if (this.busy() || !this.editor) return false;
    this.error.set('');
    this.notice.set('');
    this.busy.set(true);
    try {
      const design = action === 'rollback-design' ? {} : {
        project: { content: this.editor.getProjectData(), baseline: this.baseline },
        pages: this.exportPages(this.editor).filter(page => this.signature(page) !== this.baseline[page.key])
      };
      const result = await firstValueFrom(this.http.post<DesignState>(this.endpoint, { action, revision: this.revision, ...design }, { params: this.params }));
      this.setState(result);
      const site = this.previewOnly ? 'Preview site' : 'Website';
      this.notice.set(action === 'publish-design' ? `${site} published.` :
        action === 'rollback-design' ? `${site} restored to the previous version.` : 'Draft saved.');
      return true;
    } catch (error) {
      const message = error instanceof Error ? error.message : storefrontOrderError(error, 'The website design could not be saved.');
      this.error.set(message);
      return false;
    } finally {
      this.busy.set(false);
    }
  }

  private setState(state: DesignState): void {
    this.revision = state.revision;
    this.canRollback.set(!!state.published || !!state.previous);
  }

  private signature(page: SitePage): string {
    let hash = 2166136261;
    const text = JSON.stringify(page);
    for (let index = 0; index < text.length; index++) {
      hash = Math.imul(hash ^ text.charCodeAt(index), 16777619);
    }
    return hash.toString(16);
  }

  private exportPages(editor: Editor): SitePage[] {
    return editor.Pages.getAll().map(page => {
      const id = page.getId();
      const title = String(page.get('name') || builtInPages[id as keyof typeof builtInPages] || '').trim();
      const key = Object.hasOwn(builtInPages, id) ? id : title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
      if (!keyPattern.test(key)) throw new Error('Use a short page name that starts with a letter.');
      const component = page.getMainComponent();
      const markup = this.document.createElement('template');
      markup.innerHTML = editor.getHtml({ component });
      // Only the placeholder is published. The live Angular component supplies the current data and actions.
      markup.content.querySelectorAll('[data-exodus-slot]').forEach(element => element.replaceChildren());
      return { key, title, html: markup.innerHTML, css: editor.getCss({ component }) ?? '' };
    });
  }
}
