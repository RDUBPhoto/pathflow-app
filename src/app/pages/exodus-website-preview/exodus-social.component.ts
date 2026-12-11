import { DOCUMENT } from '@angular/common';
import { Component, DestroyRef, ElementRef, effect, inject, signal, viewChild, viewChildren } from '@angular/core';

type SocialPost = { code: string; url: string; poster: string; video: string; caption: string };

@Component({
  selector: 'app-exodus-social',
  standalone: true,
  templateUrl: './exodus-social.component.html',
  styleUrl: './exodus-social.component.scss'
})
export class ExodusSocialComponent {
  private readonly host = inject(ElementRef<HTMLElement>).nativeElement;
  private readonly document = inject(DOCUMENT);
  private readonly destroyRef = inject(DestroyRef);
  private readonly motion = this.document.defaultView?.matchMedia('(prefers-reduced-motion: reduce)');
  private readonly reelVideos = viewChildren<ElementRef<HTMLVideoElement>>('reelVideo');
  private readonly track = viewChild<ElementRef<HTMLElement>>('track');
  readonly posts = signal<SocialPost[]>([]);
  readonly paused = signal(this.motion?.matches === true);
  readonly hasVideo = (): boolean => this.posts().some(post => !!post.video);
  readonly canScrollBack = signal(false);
  readonly canScrollForward = signal(false);

  constructor() {
    const loader = new IntersectionObserver(entries => {
      if (!entries.some(entry => entry.isIntersecting)) return;
      loader.disconnect();
      void this.loadPosts();
    }, { rootMargin: '360px' });
    loader.observe(this.host);
    const onMotionChange = (event: MediaQueryListEvent): void => this.paused.set(event.matches);
    this.motion?.addEventListener('change', onMotionChange);
    this.destroyRef.onDestroy(() => {
      loader.disconnect();
      this.motion?.removeEventListener('change', onMotionChange);
    });

    effect(onCleanup => {
      const track = this.track()?.nativeElement;
      if (!track) return;
      const resize = new ResizeObserver(() => this.updateScrollState(track));
      resize.observe(track);
      onCleanup(() => resize.disconnect());
    });

    effect(onCleanup => {
      const videos = this.reelVideos().map(element => element.nativeElement);
      if (this.paused() || !videos.length) return;
      const visible = new Set<HTMLVideoElement>();
      const updatePlayback = (video: HTMLVideoElement): void => {
        if (this.document.hidden || !visible.has(video)) {
          video.pause();
          return;
        }
        if (!video.src) video.src = video.dataset['clip'] ?? '';
        video.muted = true;
        void video.play().catch(() => {});
      };
      const observer = new IntersectionObserver(entries => {
        for (const entry of entries) {
          const video = entry.target as HTMLVideoElement;
          if (entry.intersectionRatio >= .45) visible.add(video);
          else visible.delete(video);
          updatePlayback(video);
        }
      }, { threshold: .45 });
      videos.forEach(video => observer.observe(video));
      const onVisibility = (): void => videos.forEach(updatePlayback);
      this.document.addEventListener('visibilitychange', onVisibility);
      onCleanup(() => {
        observer.disconnect();
        videos.forEach(video => video.pause());
        this.document.removeEventListener('visibilitychange', onVisibility);
      });
    });
  }

  updateScrollState(track: HTMLElement): void {
    this.canScrollBack.set(track.scrollLeft > 2);
    this.canScrollForward.set(track.scrollLeft + track.clientWidth < track.scrollWidth - 2);
  }

  scrollClips(track: HTMLElement, direction: number): void {
    const width = track.firstElementChild?.getBoundingClientRect().width ?? track.clientWidth;
    track.scrollBy({ left: (width + 14) * direction, behavior: this.motion?.matches ? 'instant' : 'smooth' });
  }

  private async loadPosts(): Promise<void> {
    try {
      const response = await fetch('/api/exodus-storefront?section=social', {
        credentials: 'omit', signal: AbortSignal.timeout(8000)
      });
      if (!response.ok) return;
      const { posts } = await response.json() as { posts: SocialPost[] };
      if (!this.destroyRef.destroyed) this.posts.set(posts);
    } catch {
      // Social links remain available if the feed cannot be loaded.
    }
  }
}
