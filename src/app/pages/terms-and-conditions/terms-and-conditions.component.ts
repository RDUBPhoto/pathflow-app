
import { Component, ChangeDetectionStrategy, inject } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { ActivatedRoute } from '@angular/router';

@Component({
  selector: 'app-terms-and-conditions',
  standalone: true,
  imports: [],
  templateUrl: './terms-and-conditions.component.html',
  changeDetection: ChangeDetectionStrategy.Eager,
  styleUrls: ['./terms-and-conditions.component.scss']
})
export default class TermsAndConditionsComponent {
  readonly query = toSignal(inject(ActivatedRoute).queryParamMap, { requireSync: true });
}
