import { Component, DestroyRef, computed, inject, signal } from '@angular/core';
import { DomSanitizer } from '@angular/platform-browser';

type YouTubeUpload = { id: string; title: string; publishedAt: number };

const atomNamespace = 'http://www.w3.org/2005/Atom';
const youtubeNamespace = 'http://www.youtube.com/xml/schemas/2015';
const channelId = 'UCHvrLvamnltXb17GwnqygYQ';

function latestUploads(feed: string): YouTubeUpload[] {
  const { documentElement: root } = new DOMParser().parseFromString(feed, 'application/xml');
  if (root.localName !== 'feed' || root.namespaceURI !== atomNamespace) {
    throw new Error('Invalid YouTube feed.');
  }
  const uploads: YouTubeUpload[] = [];
  for (const entry of Array.from(root.getElementsByTagNameNS(atomNamespace, 'entry'))) {
    const id = entry.getElementsByTagNameNS(youtubeNamespace, 'videoId')[0]?.textContent?.trim() ?? '';
    const owner = entry.getElementsByTagNameNS(youtubeNamespace, 'channelId')[0]?.textContent?.trim();
    const title = entry.getElementsByTagNameNS(atomNamespace, 'title')[0]?.textContent?.trim();
    const publishedAt = Date.parse(entry.getElementsByTagNameNS(atomNamespace, 'published')[0]?.textContent ?? '');
    if (owner === channelId && /^[\w-]{11}$/.test(id) && title && Number.isFinite(publishedAt)) {
      uploads.push({ id, title, publishedAt });
    }
  }
  uploads.sort((first, second) => second.publishedAt - first.publishedAt);
  const seen = new Set<string>();
  return uploads.filter(video => {
    if (seen.has(video.id)) return false;
    seen.add(video.id);
    return true;
  }).slice(0, 4);
}

@Component({
  selector: 'app-exodus-videos',
  standalone: true,
  templateUrl: './exodus-videos.component.html',
  styleUrl: './exodus-videos.component.scss'
})
export class ExodusVideosComponent {
  private readonly sanitizer = inject(DomSanitizer);
  private readonly destroyRef = inject(DestroyRef);
  private readonly uploads = signal<YouTubeUpload[]>([]);
  readonly selectedId = signal('');
  readonly loading = signal(true);
  readonly featured = computed(() => this.uploads()[0]);
  readonly recent = computed(() => this.uploads().slice(1));
  readonly active = computed(() => this.uploads().find(video => video.id === this.selectedId()) ?? this.featured());
  readonly playerUrl = computed(() => {
    const video = this.active();
    return video ? this.sanitizer.bypassSecurityTrustResourceUrl('https://www.youtube-nocookie.com/embed/' + video.id + '?playsinline=1') : null;
  });

  constructor() {
    void this.load();
  }

  selectVideo(id: string, player: HTMLElement): void {
    this.selectedId.set(id);
    player.focus({ preventScroll: true });
    player.scrollIntoView({ block: 'nearest' });
  }

  private async load(): Promise<void> {
    try {
      const response = await fetch('/api/exodus-storefront?section=videos', {
        credentials: 'omit',
        signal: AbortSignal.timeout(7000)
      });
      if (!response.ok) return;
      const { feed } = await response.json() as { feed: string };
      if (!this.destroyRef.destroyed) this.uploads.set(latestUploads(feed));
    } catch {
      // The channel link above the gallery also works when the feed is unavailable.
    } finally {
      if (!this.destroyRef.destroyed) this.loading.set(false);
    }
  }
}
