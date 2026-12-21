import { CanDeactivateFn, Routes } from '@angular/router';
import { areaAccessGuard, redirectTechnicianGuard, registeredGuard, registrationGuard, roleGuard } from './auth/auth.guards';
import { customerProfileUnsavedGuard } from './pages/customer-profile/customer-profile.unsaved.guard';
import { exodusDomainHome } from './pages/exodus-website-preview/exodus-domain-home.guard';
import InvoiceDetailComponent from './pages/invoice-detail/invoice-detail.component';
import { environment } from '../environments/environment';

const pendingPublicActionGuard: CanDeactivateFn<{ hasPendingAction(): boolean }> = component =>
  !component.hasPendingAction();

export const routes: Routes = [
  {
    path: 'exodus-editor-preview',
    canActivate: [redirectTechnicianGuard],
    title: 'Exodus 4x4 | Preview Editor',
    data: { publicStorefront: true, ownerPreviewEditor: true },
    loadComponent: () => import('./pages/exodus-storefront-admin/exodus-site-editor.component')
  },
  {
    path: 'exodus/checkout',
    title: 'Exodus 4x4 | Test Checkout',
    data: { publicStorefront: true },
    loadComponent: () => import('./pages/exodus-website-preview/exodus-checkout.component')
  },
  {
    path: 'exodus',
    title: 'Exodus 4x4 | Custom Builds, Service & Parts',
    data: { connectedWebsite: true, publicStorefront: true },
    loadComponent: () =>
      import('./pages/exodus-website-preview/exodus-website-preview.component').then(m => m.default)
  },
  {
    path: 'website-preview',
    title: 'Exodus 4x4 | Website & Store Design Review',
    data: { publicStorefront: true },
    loadComponent: () =>
      import('./pages/exodus-website-preview/exodus-website-preview.component').then(m => m.default)
  },
  {
    path: '',
    pathMatch: 'full',
    canMatch: [exodusDomainHome],
    title: 'Exodus 4x4 | Custom Builds, Service & Parts',
    data: { connectedWebsite: true, publicStorefront: true },
    loadComponent: () =>
      import('./pages/exodus-website-preview/exodus-website-preview.component').then(m => m.default)
  },
  {
    path: '',
    pathMatch: 'full',
    title: 'Pathflow | Automotive Shop Management Software',
    canActivate: [redirectTechnicianGuard],
    loadComponent: () =>
      import('./pages/corp-home/corp-home.component').then(m => m.default)
  },
  {
    path: 'visit/:tenant',
    title: 'Your service visit',
    loadComponent: () =>
      import('./pages/customer-portal/customer-portal.component').then(m => m.default)
  },
  {
    path: 'quote-response',
    canDeactivate: [pendingPublicActionGuard],
    loadComponent: () =>
      import('./pages/quote-response/quote-response.component').then(m => m.default)
  },
  {
    path: 'quote-accepted',
    canDeactivate: [pendingPublicActionGuard],
    data: { action: 'accept' },
    loadComponent: () =>
      import('./pages/quote-response/quote-response.component').then(m => m.default)
  },
  {
    path: 'quote-declined',
    canDeactivate: [pendingPublicActionGuard],
    data: { action: 'decline' },
    loadComponent: () =>
      import('./pages/quote-response/quote-response.component').then(m => m.default)
  },
  {
    path: 'invoice-payment',
    canDeactivate: [pendingPublicActionGuard],
    loadComponent: () =>
      import('./pages/invoice-payment/invoice-payment.component').then(m => m.default)
  },
  {
    path: 'sms-opt-in-other',
    loadComponent: () =>
      import('./pages/sms-opt-in-other/sms-opt-in-other.component').then(m => m.default)
  },
  {
    path: 'privacy-policy',
    loadComponent: () =>
      import('./pages/privacy-policy/privacy-policy.component').then(m => m.default)
  },
  {
    path: 'terms-and-conditions',
    loadComponent: () =>
      import('./pages/terms-and-conditions/terms-and-conditions.component').then(m => m.default)
  },
  {
    path: 'login',
    loadComponent: () =>
      import('./pages/login/login.component').then(m => m.default)
  },
  {
    path: 'signup',
    canActivate: [redirectTechnicianGuard],
    loadComponent: () =>
      import('./pages/signup/signup.component').then(m => m.default)
  },
  {
    path: 'register',
    canActivate: [registrationGuard],
    loadComponent: () =>
      import('./pages/register/register.component').then(m => m.default)
  },
  {
    path: 'billing',
    canActivate: [registeredGuard],
    loadComponent: () =>
      import('./pages/register/register.component').then(m => m.default)
  },
  {
    path: 'sms-opt-in',
    loadComponent: () =>
      import('./pages/sms-opt-in/sms-opt-in.component').then(m => m.default)
  },
  {
    path: 'job-portal',
    title: 'Job Portal | Pathflow',
    data: { connected: true, staffOnly: true, jobsOnly: true },
    canActivate: [registeredGuard],
    loadComponent: () =>
      import('./pages/parts-requests-preview/parts-requests-preview.component').then(m => m.default)
  },
  ...(environment.features.demoTools ? [
    ...['parts-requests', 'parts-requests/shop'].map(path => ({
      path,
      title: 'Job Portal | Pathflow',
      data: { connected: true },
      canActivate: [registeredGuard],
      loadComponent: () =>
        import('./pages/parts-requests-preview/parts-requests-preview.component').then(m => m.default)
    })),
    {
      path: 'parts-requests/staff',
      title: 'Job Portal | Pathflow',
      data: { connected: true, staffOnly: true },
      canActivate: [registeredGuard],
      loadComponent: () =>
        import('./pages/parts-requests-preview/parts-requests-preview.component').then(m => m.default)
    },
    {
      path: 'parts-requests/setup',
      title: 'Job Portal Setup | Pathflow',
      canActivate: [registeredGuard, roleGuard],
      data: { roles: ['admin'] },
      loadComponent: () =>
        import('./pages/parts-requests-preview/parts-requests-setup.component').then(m => m.default)
    },
    {
      path: 'parts-requests/sample',
      canActivate: [redirectTechnicianGuard],
      title: 'Parts Requests Sample | Pathflow',
      loadComponent: () =>
        import('./pages/parts-requests-preview/parts-requests-preview.component').then(m => m.default)
    },
    {
      path: 'supplier-lookup',
      title: 'Supplier Lookup | Pathflow',
      data: { lookup: true },
      canActivate: [registeredGuard],
      loadComponent: () =>
        import('./pages/parts-requests-preview/parts-requests-preview.component').then(m => m.default)
    }
  ] : []),
  {
    canActivate: [registeredGuard],
    path: '',
    loadComponent: () =>
      import('./layout/internal-shell/internal-shell.component').then(m => m.InternalShellComponent),
    children: [
      { path: '', pathMatch: 'full', redirectTo: 'dashboard' },
      {
        path: 'dashboard',
        canActivate: [areaAccessGuard],
        data: { area: 'dashboard' },
        loadComponent: () =>
          import('./pages/dashboard/dashboard.component').then(m => m.default)
      },
      {
        path: 'customers/new',
        canActivate: [areaAccessGuard],
        data: { area: 'customers' },
        canDeactivate: [customerProfileUnsavedGuard],
        loadComponent: () =>
          import('./pages/customer-profile/customer-profile.component').then(m => m.default)
      },
      {
        path: 'customers/duplicates',
        canActivate: [areaAccessGuard],
        data: { area: 'customers' },
        loadComponent: () =>
          import('./pages/customers-merge/customers-merge.component').then(m => m.default)
      },
      {
        path: 'customers/:id',
        canActivate: [areaAccessGuard],
        data: { area: 'customers' },
        canDeactivate: [customerProfileUnsavedGuard],
        loadComponent: () =>
          import('./pages/customer-profile/customer-profile.component').then(m => m.default)
      },
      {
        path: 'customers',
        canActivate: [areaAccessGuard],
        data: { area: 'customers' },
        loadComponent: () =>
          import('./pages/customers/customers.component').then(m => m.default)
      },
      {
        path: 'schedule',
        canActivate: [areaAccessGuard],
        data: { area: 'jobs' },
        loadComponent: () =>
          import('./pages/schedule/schedule.component').then(m => m.default)
      },
      {
        path: 'inventory',
        canActivate: [areaAccessGuard],
        data: { area: 'inventory' },
        loadComponent: () =>
          import('./pages/inventory/inventory.component').then(m => m.default)
      },
      {
        path: 'website-store',
        title: 'Website & Store | Pathflow',
        canActivate: [roleGuard],
        data: { roles: ['admin', 'superadmin'] },
        loadComponent: () => import('./pages/exodus-storefront-admin/exodus-storefront-shell.component'),
        children: [
          { path: '', pathMatch: 'full', redirectTo: 'website' },
          {
            path: 'website',
            title: 'Website Overview | Pathflow',
            loadComponent: () => import('./pages/exodus-storefront-admin/exodus-storefront-overview.component')
          },
          {
            path: 'products',
            title: 'Store Products | Pathflow',
            loadComponent: () => import('./pages/exodus-storefront-admin/exodus-storefront-admin.component')
          },
          {
            path: 'shipping',
            title: 'Store Shipping | Pathflow',
            loadComponent: () => import('./pages/exodus-storefront-admin/exodus-storefront-shipping.component')
          },
          {
            path: 'editor',
            title: 'Site Editor | Pathflow',
            loadComponent: () => import('./pages/exodus-storefront-admin/exodus-site-editor.component')
          },
          {
            path: 'owner-preview-editor',
            title: 'Site Editor | Pathflow',
            loadComponent: () => import('./pages/exodus-storefront-admin/exodus-owner-preview.component')
          },
          { path: 'email-domain', pathMatch: 'full', redirectTo: 'settings' },
          {
            path: 'settings',
            title: 'Website Settings | Pathflow',
            loadComponent: () => import('./pages/exodus-storefront-admin/exodus-website-settings.component')
          },
          {
            path: 'promotions',
            title: 'Store Promotions | Pathflow',
            loadComponent: () => import('./pages/exodus-storefront-admin/exodus-storefront-promotions.component')
          },
          {
            path: 'orders',
            title: 'Website Orders | Pathflow',
            loadComponent: () => import('./pages/exodus-storefront-admin/exodus-storefront-orders.component')
          },
          {
            path: 'orders/:orderId',
            title: 'Website Order Details | Pathflow',
            loadComponent: () => import('./pages/exodus-storefront-admin/exodus-storefront-order-detail.component')
          }
        ]
      },
      {
        path: 'purchase-orders',
        canActivate: [areaAccessGuard],
        data: { area: 'purchase-orders' },
        loadComponent: () =>
          import('./pages/purchase-orders/purchase-orders.component').then(m => m.default)
      },
      {
        path: 'tasks',
        canActivate: [areaAccessGuard],
        data: { area: 'tasks' },
        loadComponent: () =>
          import('./pages/tasks/tasks.component').then(m => m.default)
      },
      {
        path: 'jobs/detail',
        canActivate: [areaAccessGuard],
        data: { area: 'jobs' },
        loadComponent: () =>
          import('./pages/job-detail/job-detail.component').then(m => m.default)
      },
      {
        path: 'invoices/new',
        canActivate: [areaAccessGuard],
        data: { area: ['quotes', 'invoices'] },
        loadComponent: () =>
          import('./pages/invoices-new/invoices-new.component').then(m => m.default)
      },
      {
        path: 'quotes/:id',
        canActivate: [areaAccessGuard],
        data: { area: 'quotes' },
        component: InvoiceDetailComponent
      },
      {
        path: 'invoices/:id/charge',
        canActivate: [areaAccessGuard],
        canDeactivate: [pendingPublicActionGuard],
        data: { area: 'invoices', staffCharge: true },
        loadComponent: () =>
          import('./pages/invoice-payment/invoice-payment.component').then(m => m.default)
      },
      {
        path: 'invoices/:id',
        canActivate: [areaAccessGuard],
        canDeactivate: [pendingPublicActionGuard],
        data: { area: 'invoices' },
        component: InvoiceDetailComponent
      },
      {
        path: 'invoices',
        redirectTo: 'quotes-invoices',
        pathMatch: 'full'
      },
      {
        path: 'quotes-invoices',
        canActivate: [areaAccessGuard],
        data: { area: ['quotes', 'invoices'] },
        loadComponent: () =>
          import('./pages/invoices/invoices.component').then(m => m.default)
      },
      {
        path: 'reports',
        canActivate: [areaAccessGuard],
        data: { area: 'reports' },
        loadComponent: () =>
          import('./pages/reports/reports.component').then(m => m.default)
      },
      {
        path: 'messages',
        canActivate: [areaAccessGuard],
        data: { area: 'customers' },
        loadComponent: () =>
          import('./pages/messages/messages.component').then(m => m.default)
      },
      {
        path: 'user-settings',
        loadComponent: () =>
          import('./pages/user-settings/user-settings.component').then(m => m.default)
      },
      {
        path: 'admin-settings',
        canActivate: [roleGuard],
        data: { roles: ['admin'], area: 'settings-admin' },
        loadComponent: () =>
          import('./pages/admin-settings/admin-settings.component').then(m => m.default)
      },
      {
        path: 'forbidden',
        loadComponent: () =>
          import('./pages/forbidden/forbidden.component').then(m => m.default)
      }
    ]
  },
  { path: '**', redirectTo: '' }
];
