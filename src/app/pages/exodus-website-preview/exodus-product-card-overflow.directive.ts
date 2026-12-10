import { afterNextRender, DestroyRef, Directive, ElementRef, inject, signal } from '@angular/core';

@Directive({
  selector: '[exodusProductCardOverflow]',
  exportAs: 'exodusProductCardOverflow',
  standalone: true,
})
export class ExodusProductCardOverflow {
  readonly clipped = signal(false);

  constructor() {
    const host: HTMLElement = inject(ElementRef).nativeElement;
    const destroyRef = inject(DestroyRef);

    afterNextRender({
      read: () => {
        const fields = Array.from(host.querySelectorAll<HTMLElement>('[data-card-clamp]'));
        const checkOverflow = () => this.clipped.set(fields.some(field =>
          field.scrollHeight > field.clientHeight || field.scrollWidth > field.clientWidth
        ));
        const resize = new ResizeObserver(checkOverflow);
        const textChanges = new MutationObserver(checkOverflow);

        for (const field of fields) {
          resize.observe(field);
          textChanges.observe(field, { subtree: true, characterData: true, childList: true });
        }
        checkOverflow();

        destroyRef.onDestroy(() => {
          resize.disconnect();
          textChanges.disconnect();
        });
      },
    });
  }
}
