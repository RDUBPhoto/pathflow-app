import { Component, effect, inject, input, signal } from '@angular/core';
import { Subscription } from 'rxjs';
import { CustomerPortalApi, PortalPhoto } from '../../services/customer-portal-api.service';
import type { BusinessSocialLinks } from '../../services/business-profile.service';
import { UiIcon } from '../../ui/icons';

type SocialPhoto = { file: File; url: string; canShare: boolean };

@Component({
  selector: 'app-visit-shared-photos',
  imports: [UiIcon],
  template: `
    <section class="card mt-3" aria-labelledby="visit-photos-heading">
      <div class="card-header shared-photos-heading">
        <div>
          <h2 class="card-title" id="visit-photos-heading">Shared photos</h2>
          @if (businessName()) { <div class="text-secondary small">Posting your build? Tag {{ businessName() }}.</div> }
        </div>
        @if (socialLinks()?.instagram || socialLinks()?.facebook) {
          <div class="social-links" role="group" aria-label="Shop social pages">
            @if (socialLinks()?.instagram; as url) {
              <a class="btn btn-sm btn-outline-secondary" [href]="url" target="_blank" rel="noopener noreferrer">
                Instagram <ui-icon name="external-link"></ui-icon>
              </a>
            }
            @if (socialLinks()?.facebook; as url) {
              <a class="btn btn-sm btn-outline-secondary" [href]="url" target="_blank" rel="noopener noreferrer">
                Facebook <ui-icon name="external-link"></ui-icon>
              </a>
            }
          </div>
        }
      </div>
      <div class="card-body gallery">
        @for (photo of photos(); track photo.id; let i = $index) {
          @let src = urls()[photo.id];
          @if (src) {
            <div class="photo-item">
              <a class="photo" [href]="src" target="_blank" rel="noopener noreferrer"
                [attr.aria-label]="'Open photo ' + (i + 1) + ' in a new tab'">
                <img [src]="src" [alt]="'Vehicle photo ' + (i + 1)" decoding="async">
              </a>
              @if (socialPhotos()[photo.id]; as social) {
                <div class="photo-actions">
                  <a class="btn btn-sm btn-outline-secondary" [href]="social.url" [download]="social.file.name"
                    [attr.aria-label]="'Download photo ' + (i + 1)">Download</a>
                  @if (social.canShare) {
                    <button type="button" class="btn btn-sm btn-outline-primary" [disabled]="sharing()"
                      [attr.aria-label]="'Share photo ' + (i + 1)" (click)="share(social.file)">Share</button>
                  }
                </div>
              } @else if (socialUnavailable().includes(photo.id)) {
                <span class="text-secondary small">Photo download unavailable</span>
              }
            </div>
          } @else if (unavailable().includes(photo.id)) {
            <span class="photo text-secondary">Photo unavailable</span>
          } @else {
            <span class="photo text-secondary" role="status">Loading photo...</span>
          }
        }
      </div>
      @if (shareError()) { <p class="text-secondary small mx-3 mb-3" role="status">{{ shareError() }}</p> }
    </section>
  `,
  styles: `
    .shared-photos-heading { flex-wrap: wrap; justify-content: space-between; gap: .5rem 1rem; }
    .social-links { display: flex; flex-wrap: wrap; gap: .4rem; }
    .social-links .btn { min-height: 36px; }
    .gallery { display: grid; gap: .85rem; grid-template-columns: repeat(auto-fill, minmax(min(100%, 12rem), 1fr)); }
    .photo-item { min-width: 0; }
    .photo { display: grid; place-items: center; aspect-ratio: 4 / 3; min-width: 0; background: var(--app-surface); }
    img { display: block; width: 100%; height: 100%; aspect-ratio: 4 / 3; object-fit: contain; border-radius: 6px; }
    .photo-actions { display: flex; flex-wrap: wrap; gap: .4rem; margin-top: .45rem; }
    .photo-actions .btn { min-height: 36px; }
  `
})
export class SharedPhotosComponent {
  readonly photos = input.required<PortalPhoto[]>();
  readonly tenant = input.required<string>();
  readonly token = input.required<string>();
  readonly businessName = input('');
  readonly socialLinks = input<BusinessSocialLinks>();
  readonly urls = signal<Record<string, string>>({});
  readonly unavailable = signal<string[]>([]);
  readonly socialPhotos = signal<Record<string, SocialPhoto>>({});
  readonly socialUnavailable = signal<string[]>([]);
  readonly sharing = signal(false);
  readonly shareError = signal('');
  private readonly portal = inject(CustomerPortalApi);

  constructor() {
    effect(onCleanup => {
      const tenant = this.tenant();
      const token = this.token();
      const photos = this.photos();
      const objectUrls: string[] = [];
      this.urls.set({});
      this.unavailable.set([]);
      this.socialPhotos.set({});
      this.socialUnavailable.set([]);
      this.shareError.set('');
      const pending = photos.map((photo, index) => ({ ...photo, index }));
      let cancelled = false;
      const subscriptions = new Set<Subscription>();
      const next = () => {
        const photo = pending.shift();
        if (cancelled || !photo) return;
        const sub = this.portal.readPhoto(tenant, token, photo.id).subscribe({
          next: blob => {
            const url = URL.createObjectURL(blob);
            objectUrls.push(url);
            this.urls.update(urls => ({ ...urls, [photo.id]: url }));
            void this.socialCopy(url, photo.index + 1).then(file => {
              if (cancelled) return;
              const url = URL.createObjectURL(file);
              objectUrls.push(url);
              const canShare = typeof navigator.share === 'function' && !!navigator.canShare?.({ files: [file] });
              this.socialPhotos.update(items => ({ ...items, [photo.id]: { file, url, canShare } }));
            }).catch(() => {
              if (!cancelled) this.socialUnavailable.update(ids => [...ids, photo.id]);
            }).finally(next);
          },
          error: () => {
            this.unavailable.update(ids => [...ids, photo.id]);
            next();
          }
        });
        subscriptions.add(sub);
        sub.add(() => subscriptions.delete(sub));
      };
      for (let worker = 0; worker < 3; worker++) next();
      onCleanup(() => {
        cancelled = true;
        subscriptions.forEach(sub => sub.unsubscribe());
        objectUrls.forEach(url => URL.revokeObjectURL(url));
      });
    });
  }

  async share(file: File) {
    if (this.sharing()) return;
    this.shareError.set('');
    this.sharing.set(true);
    try {
      await navigator.share({ files: [file] });
    } catch (error) {
      if (!(error instanceof DOMException && error.name === 'AbortError')) {
        this.shareError.set('Could not open the share menu. Download the photo to post it.');
      }
    } finally {
      this.sharing.set(false);
    }
  }

  private async socialCopy(src: string, position: number): Promise<File> {
    const image = new Image();
    image.src = src;
    await image.decode();
    const scale = Math.min(1, 1800 / Math.max(image.naturalWidth, image.naturalHeight));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
    const context = canvas.getContext('2d', { alpha: false });
    if (!context) throw new Error('Photo conversion unavailable.');
    context.fillStyle = '#fff';
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/jpeg', .88));
    if (!blob) throw new Error('Photo conversion unavailable.');
    return new File([blob], `vehicle-photo-${position}.jpg`, { type: 'image/jpeg' });
  }
}
