# Exodus 4x4 website and commerce

**Version** 1.10 · **Date** December 10, 2026 · **Owner** Exodus 4x4 / RDUBPhoto

**Status** Layout approved. The refreshed website and 17-product shop are ready for owner review in Azure staging.

**Design preview:** `/website-preview` in the existing application. See [design review](EXODUS_WEBSITE_DESIGN_REVIEW.md).

## 1. Product intent

Build a modern Exodus 4x4 website and a vehicle-aware parts store, managed from the existing Pathflow shop application. Customers discover our builds and services, request a build quote, select their vehicle, find suitable products, purchase parts or request installation, and follow their order. Staff manage website content, lead forms, products, connections, stock, orders, jobs, purchasing and communications in one workspace.

The replacement removes the need to maintain a separate Squarespace lead embed. It should provide the convenience customers expect from Shopify while using Exodus's existing customer, job, inventory and payment foundations. Shopify is a reference for the experience, not a selected backend or a requirement to migrate payment providers.

The approved design is implemented as a connected website with quote intake, a curated catalog and sandbox checkout for pickup or configured shipping. Staff can create products in the store or publish existing Parts Catalog records. Product purchases flow to Website & Store → Orders. Supplier order placement follows validation of each supplier connection.

### Outcomes and measurement

Measure qualified website leads, lead-to-quote and quote-to-job conversion, time to first response, revenue from online orders, conversion and checkout completion, average order value, installation attachment rate, fitment returns, stock-related cancellations, supplier acknowledgement time, shipment exceptions and staff time per order. Establish current baselines before setting business growth targets. Track the source page, campaign and relevant product/build on each lead without placing personal information in analytics.

## 2. Evidence and boundaries

| Source | What it informs |
| --- | --- |
| [Current Exodus website](https://exodus4x4.com/) reviewed December 9, 2026 | Gold logo, services, contact details and portfolio |
| [Shop owner's Shopify preview](https://lc3bjj66xndv014g-83886669894.shopifypreview.com/) reviewed December 9, 2026 | Primary navigation order, homepage destinations and Free quote action |
| [Existing build portfolio](https://exodus4x4.com/custom-jeep) | Wrangler/Gladiator build galleries, build sheets, walk-around videos and quote context |
| [HEMI swaps](https://exodus4x4.com/jeep-hemi) and [regears](https://exodus4x4.com/jeep-regear) | Preserve dedicated, useful service pages and existing search entry points |
| [Wheel Vault PRD](../../../../Wholesale%20Auto%20Gear/theWheelVault/docs/PRD.md), v1.3, November 11, 2026 | Product/variant/supplier separation; fitment evidence; feed incidents; stock freshness; reusable templates; website editing; order/payment/fulfillment separation |
| Prior chats: “Research vehicle fitment mapping,” “Streamlining SKU Fitment,” “Shopify redesign options” | Vehicle matching and data entitlement are distinct from having a supplier inventory feed; keep shopping quiet and vehicle-first. Older assistant vendor claims are not evidence of a current contract. |
| This repository: [README](../README.md), inventory and purchase-order services, widget lead endpoint, payment gateway settings and PayLynx implementation | Reuse existing platform capabilities and supplier restrictions rather than creating a disconnected store |

### Current foundation versus new work

The repository contains an Angular application, Azure Functions APIs, tenant-aware customers/jobs, lead intake at `/api/widget/lead`, inventory items/needs, brand-to-supplier rules, supplier SKU aliases, purchase-order lines with tracking fields, email/SMS services and PayLynx payment processing. SQL and legacy Table Storage backends exist. The connected milestones add native form settings, listings with vehicle fitment, Promotions, and sandbox sales orders in the admin workspace. Full page publishing, live checkout and supplier purchasing remain in the delivery sequence below.

**Payment default:** reuse the shop's configured and verified gateway through its existing payment abstraction. The implementation documented here is PayLynx; confirm the Exodus tenant/location/mode during checkout implementation. Do not import Wheel Vault's Authorize.net or Affirm requirements into Exodus. No new payment processor is selected by this PRD.

**Not inherited from Wheel Vault:** wholesale pricing, native mobile apps, eBay publishing, mandatory financing, its framework choices or its budget decisions. These can be evaluated separately if Exodus requests them. Fitment Group, SEMA/ACES/PIES and existing supplier connectors are candidates, not confirmed Exodus entitlements.

## 3. Delivery sequence

| Phase | Deliverable | Acceptance gate |
| --- | --- | --- |
| D0 · Approved design | Responsive website, services, builds, catalog, product, cart and internal commerce layouts with a revised red, black and gold design | Owner reviews the revised layout. The catalog identifies sample pricing, fitment and status. |
| D1 · Website and leads | Public website, CMS/navigation, build/service templates, media, native quote form and shared lead settings, redirects/SEO, staging | A staff edit updates a preview and published page without a code edit. A real staging inquiry creates one lead in the correct shop with context and consent. Rollback and mobile flow pass. |
| D2 · Data foundation and catalog | Connection workspace, curated import, canonical products/variants, supplier offers, fitment adapter, inventory projection, catalog/product pages | Approved sample feeds map correctly; stale/unknown stock is withheld; vehicle eligibility is consistent; suppliers and costs stay private. Quote-only catalog can launch independently if approved. |
| D3 · Retail ordering | Cart, guest checkout, existing gateway, tax/shipping, staff review, customer order status, receipts, returns foundation, installation handoff | Sandbox payment and reconciliation, stock concurrency, refunds, shipping/tax policy and order/job accounting tests pass. Owner approves launch configuration. |
| D4 · Supplier fulfillment | Approved supplier connectors place orders, capture acknowledgements, process partial orders, route tracking and handle exceptions | Each enabled supplier passes sandbox or controlled order/cancel/recovery scenarios. Duplicate or uncertain submissions cannot place duplicate POs. Start with staff-reviewed release. |
| D5 · Growth | Consent-based marketing, abandonment journeys, richer build-to-cart bundles, reviews, search/merchant feeds and advanced reporting | Consent, suppression, attribution and catalog-feed consistency verified. No marketing begins merely because a customer ordered. |

Phases may overlap in development, but new supplier purchasing depends on proven connections. We can launch marketing pages before checkout. Payments, supplier ordering and campaigns have independent enable/disable controls; stopping new orders must preserve customer order status and payment reconciliation.

### Connected MVP review checklist

- [x] Approve the website and shop layout.
- [x] Manage the native contact form in **Pathflow → Admin Settings → Web Widget** at `/admin-settings?section=widget`. Admins can update the confirmation and set a button label and optional budget prompt for specific inquiries.
- [x] Create stock-linked products manually or publish and unpublish existing inventory listings in **Website & Store → Products**. The connected website at `/exodus?screen=shop` filters published parts by year, make and model. Staff enter supported year ranges and confirm any trim or modification requirements with the customer. Universal items are labeled.
- [x] Send website and product inquiries to the Dashboard Leads lane with customer and vehicle details. Product inquiries include the selected part number and the linked inventory record. The browser workflow was verified on a disposable workspace with a mobile viewport and test inventory.
- [x] Add **Website & Store → Orders** with new-order counts, a list and detail pages. Opening a detail marks the order seen for that admin.
- [x] Deploy the connected Azure staging origin, provision an isolated workspace and verify a sample quote in Leads.
- [ ] Add owner-approved products and fitment and complete the owner’s review in staging.
- [x] Save percentage or fixed-dollar codes in **Website & Store → Promotions** with inclusive start and end dates.
- [x] Verify pickup checkout in a mobile browser against the configured PayLynx sandbox. A test card purchase used the dated promo, produced one order in Pathflow and created no quote or lead. API tests also cover concurrent submission, a pending result, date boundaries and a fully discounted order.
- [x] Reserve pickup stock before sandbox payment. Failed carts and declined payments release stock. Uncertain payments retain stock for reconciliation. Admins can release confirmed test reservations in Orders.
- [x] Record one simulated customer receipt in Pathflow after each confirmed sandbox purchase. Staff can see receipt status and retry an incomplete record from the order.
- [ ] Confirm the production workspace and gateway configuration. Finalize tax, shipping, job and website stock coordination, installation handoff and live receipt delivery.
- [ ] Pass the public-access and uptime launch checks on the production domain. Verify signed-out browsing, staff session expiry, continuity during deploys and external outage alerting.
- [ ] Connect approved supplier feeds, verify ordering and tracking with one supplier, then add opt-in marketing and unsubscribe handling.

The connected Functions require `EXODUS_STOREFRONT_TENANT_ID` and `EXODUS_STOREFRONT_ORIGIN` in the environment. The origin is the exact website origin, with HTTPS on a hosted deployment. Enable these only in the intended environment and use the corresponding workspace in Pathflow. The original owner review URL uses the separate sample design. Use a staging origin for the first pilot. Test checkout uses `EXODUS_CHECKOUT_MODE=sandbox` and the workspace’s connected PayLynx test gateway. It verifies published price, selected vehicle and pickup stock, snapshots the final order and marks the record as a test. Sandbox pickup uses test totals without tax. Reservation records use the current Parts Catalog quantity and reduce sandbox checkout availability. Stock counts in Parts Catalog are untouched. Test receipts are recorded through Pathflow’s email service in simulated mode. Supplier submissions stay disabled.

### Verification before staging · December 9, 2026

| Check | Result |
| --- | --- |
| Release build and deploy artifacts | Angular production build passed. The deploy verifier checks the three required storefront Functions. |
| Automated regression | 183 API tests, 116 Angular unit tests and 43 shop and auth browser tests passed. The API run included the isolated inventory workflow tests. |
| Website and staff workflows | Staff permissions and workspace isolation, product publishing and fitment, mobile quote intake, order badges and persisted read state passed in the browser. The Azure owner preview rendered its sample catalog. |
| Checkout and fulfillment | PayLynx confirmed the $105.50 sandbox capture. Pathflow recorded one sales order and one simulated receipt. Releasing its test hold reopened availability. Two simultaneous requests for the last unit resulted in one reservation and one order. |
| Storage compatibility | Fixed SQL-adapter compatibility for unpublishing, promotion edits and consecutive checkout writes. Tests cover both adapter interfaces. Connected staging still needs a run against its database and configuration. |

### Connected Azure staging · December 9, 2026

The [staging storefront](https://lemon-desert-0aa54e110.5.azurestaticapps.net/exodus) and [staging Orders](https://lemon-desert-0aa54e110.5.azurestaticapps.net/website-store/orders) use an isolated Azure Table database. The workspace includes sample Jeep Wrangler and Ford Bronco products and the `STAGING10` promo code. Staff sign-in, publishing, vehicle filtering and quote intake passed in the hosted browser. PayLynx confirmed the $119.00 pickup test order `TEST-8FBDA4EF7A5F`. Pathflow recorded the sale, reserved the test stock and saved one simulated receipt. Production Azure SQL verification and customer-facing launch settings remain open.

### Owner catalog review · December 10, 2026

Use the existing [local Pathflow workspace](http://localhost:4200/website-store/website) on port 4200 for day-to-day testing. Make storefront code and review catalog changes available locally first. Azure staging provides a shareable copy for owner review.

Four products from the owner's Shopify preview are available for quote requests in the staging shop. Product photos and reference prices came from the preview, and the year, make and model entries use manufacturer fitment evidence. The shop can review the images, fitment notes and prices below before approving the listings for checkout. [Staging shop](https://lemon-desert-0aa54e110.5.azurestaticapps.net/exodus?screen=shop) · [Owner's Shopify preview](https://lc3bjj66xndv014g-83886669894.shopifypreview.com/collections/all)

| Part | Staging vehicle filter | Shopify preview price | Fitment source |
| --- | --- | ---: | --- |
| EVO black tailgate plate, `1124B` | 2007–2017 Jeep Wrangler JK/JKU | $89.00 | [EVO Manufacturing](https://evomfg.com/collections/jk-tire-carriers/products/gate-plate-black-jk-jku) |
| Motobilt rear gate MOLLE panel, `MB5554-A` | 2019–2026 Jeep Wrangler JL/JLU | $359.00 | [Motobilt](https://motobilt.com/products/rear-gate-molle-panel-for-jl-jlu) |
| Motobilt front door MOLLE pockets, `MB5549` | 2019–2026 Jeep Wrangler JL/JLU and 2020–2026 Jeep Gladiator JT | $79.00 | [Motobilt](https://motobilt.com/products/front-door-molle-mount-for-jl-jlu-jt) |
| NACHO Quatro fog-light mounts, `V3BC1` | 2021–2026 Ford Bronco with factory plastic bumper and fog pockets | $89.99 | [NACHO Lighting](https://nacholightingco.com/products/v3bc1) |

The Wrangler listings ask the shop to confirm generation for 2018. The current selector has one Wrangler model, and 2018 spans both JK and JL. Bronco shoppers see the bumper requirement on the listing. Desktop and mobile staging checks verified the photos, matching and excluded products, and quote-only purchase controls. [Exodus Wrangler generation reference](https://exodus4x4.com/jeep-regear)

**Owner review pending.** Confirm the SKUs, supported applications, sell prices, and available quantities or supplier source. These listings are quote-only during review. The two sample products remain available for PayLynx sandbox checkout.

#### Hosted website and catalog refresh

The [owner review website](https://lemon-desert-0aa54e110.5.azurestaticapps.net/exodus) includes the new homepage video and navigation, the latest YouTube upload with three previous videos, and the redesigned customer reviews. The [review shop](https://lemon-desert-0aa54e110.5.azurestaticapps.net/exodus?screen=shop) contains the original six items plus the seven Bronco listings below and four Wheel Pros listings. The 11 additions are quote-only. A 2024 Ford Bronco returns 13 listings in staging. The review store uses the existing isolated workspace and sandbox checkout. Checkout needs the free-shipping threshold and exception rates before the advertised offer can go live.

The website code and staff tools are deployed in the existing Exodus production workspace. **Website & Store → View owner preview** points to the temporary Azure site above. Production lead intake is enabled at the [Pathflow storefront](https://www.pathflow-app.com/exodus). The production workspace has no published products and checkout is disabled. The owner's preview retains its review catalog and test checkout.

#### Local Bronco catalog review

The [local shop](http://localhost:4200/exodus?screen=shop) shows 10 results for a 2024 Ford Bronco after adding seven SKUs from the owner's catalog. The seven additions are quote-only pending price and stock confirmation. Shoppers see bumper, trim and suspension requirements before requesting a quote. The catalog reuses the existing Parts Catalog record for `447762UP`. [Owner's Bronco collection](https://lc3bjj66xndv014g-83886669894.shopifypreview.com/collections/ford-bronco)

| Part | Bronco application | Shopify preview price | Fitment source |
| --- | --- | ---: | --- |
| Baja Designs XL Sport A-pillar lights, `447753` | 2021–2026, toggle switch harness | $511.95 | [Baja Designs](https://www.bajadesigns.com/products/ford-xl-sport-a-pillar-light-kit-ford-2021-22-bronco/447753/) |
| Baja Designs OnX6+ roof light bar, `447757` | 2021–2026, toggle switch harness | $2,174.95 | [Baja Designs](https://www.bajadesigns.com/products/ford-onx6-50-inch-roof-mount-light-kit-ford-2021-22-bronco/447757/) |
| Baja Designs Squadron SAE amber fog lights, `447762UP` | 2021–2026, factory steel bumper and auxiliary switches | $1,166.95 | [Baja Designs](https://www.bajadesigns.com/products/ford-squadron-sae-dual-s2-sport-fog-pocket-light-kit-ford-2021-on-bronco-bronco-raptor-2022-on-note-steel-bumper/447762UP/) |
| Baja Designs Dual S1 reverse lights, `447765` | 2021–2026, excludes Raptor and Sasquatch | $608.95 | [Baja Designs](https://www.bajadesigns.com/products/ford-s1-dual-reverse-light-kit-ford-2021-2022-bronco/447765/) |
| Foutz 1-inch front leveling kit, `FMI0504039007NA00` | 2021–2026, Sasquatch with factory Bilstein shocks | $249.99 | [Foutz Motorsports](https://www.foutzmotorsports.com/products/2021-2022-bronco-1-front-leveling-kit-1) |
| Foutz rear control arms, `FMI050404110040100` | 2021–2026, raw billet finish | $2,759.99 | [Foutz Motorsports](https://www.foutzmotorsports.com/products/bronco-rear-suspension-kit-billet-aluminum-rear-arms) |
| EVO Enforcer Stage 1 lift with King coilovers, `BR1001S1K` | 2021–2025, excludes Raptor, reduced net lift on Sasquatch | $4,741.34 | [EVO Manufacturing](https://evomfg.com/collections/suspension/products/ford-bronco-enforcer-with-2-5-king-shocks) |

## 4. Public information architecture and design

**WEB-01 · Brand.** Retain the gold Exodus logo. Use black, gold and shop red with warm white for readable catalog surfaces. Use the color palette throughout vehicle selection, fitment, cart and contact. Use real Exodus photography on the website and approved supplier photography for catalog products. Keep language direct and practical. Verify fitment, stock, performance and review claims before publication.

**WEB-02 · Navigation.** The primary navigation follows the shop owner's preview: Services, Builds, Videos, Reviews, Shop and Contact in that order. The logo links home. Services, Videos, Reviews and Contact open homepage sections. Builds opens the gallery. Shop opens the catalog with year, make and model visible above the results. Keep HEMI swaps and regears under Services, Employee of the Month in the footer, and quick access to phone, search and cart. The red **Contact Us Now** buttons in the header, hero and contact section open the native contact form. The selected vehicle stays visible in shopping. Staff administration lives in Pathflow.

| Existing destination | Proposed destination / migration |
| --- | --- |
| `/` | Modern home: build/services story, vehicle finder, portfolio, shop entry, contact |
| `/#services` | `/services` plus reachable home service section |
| `/custom-jeep` | `/builds`; preserve a tested redirect or retain the original URL |
| `/jeep-hemi` | Dedicated HEMI service page; retain URL or redirect individually |
| `/jeep-regear` | Dedicated regear page; retain URL or redirect individually |
| `/more-power` | Add Power landing or redirect to relevant service page after content audit |
| `/employee-of-the-month` | Preserve content and a discoverable footer/About link |
| `/#contact-us-here` | Native quote/contact section; retain the original anchor during migration |
| New | `/shop`, category/brand/vehicle listings, `/products/:slug`, `/cart`, `/checkout`, order status and account/garage |

**WEB-03 · Page templates.** Build reusable templates for home, services landing/detail, builds listing/detail, about/team, contact, product listings, product detail, buying guides, policies, cart, checkout, order confirmation/status and account. Product and collection pages are data-driven; a new product must not require a new code page. Listing facets vary by category.

**WEB-04 · Builds.** Store vehicle, approved photography/video, project narrative, specifications, services and linked published product variants. Offer “Build something similar” with the build ID attached to the inquiry and “Shop this build” where valid products exist. Do not infer a build's parts from its image. Customer media needs publication permission; do not expose job/customer details automatically.

**WEB-05 · Services.** Cover suspension, wheels/tires, regears, engine performance/HEMI swaps, heavy-duty axles, fabrication, gear and alignment. Include process, useful FAQs, relevant builds and a scoped quote action. Service or install prices are estimates only until approved; do not promise appointments, emissions eligibility or completion times from old copy.

**WEB-06 · Mobile and accessibility.** Responsive layouts, useful alt text, semantic headings, keyboard navigation, visible focus, labeled fields and recoverable validation. Target WCAG 2.2 AA. Use a mobile filter drawer and readable product details, with a sticky purchase/quote action where helpful. Avoid autoplay audio, hero carousels and blocking signup overlays. Honor reduced motion.

**WEB-07 · YouTube uploads.** The homepage features the newest public upload from the [Exodus 4x4 channel](https://www.youtube.com/@Exodus4x4) with three previous uploads that can play in the same embedded player. Refresh the upload list from YouTube on page visits with a short server cache. Keep the channel link available during feed interruptions.

**WEB-08 · Follow the Build.** Show the latest public Exodus Instagram posts in a sideways carousel with links to Instagram, Facebook and YouTube. Clips play muted when visible and users can pause them. Reduced motion starts the carousel with stills. The current feed comes from the shop’s public Mintt Instafeed. Verify continuity of that feed before retiring the owner's Shopify setup. [Owner’s homepage reference](https://lc3bjj66xndv014g-83886669894.shopifypreview.com/#follow)

**WEB-09 · Site editor.** Start the owner’s GrapesJS Studio editor with the existing Exodus design, including the homepage, services, builds, shared header and footer, and layouts for the shop and product pages. Keep the original storefront available as the default published design. Saving a draft has no public effect. Publishing an untouched design must preserve the default appearance. Page edits can be published or rolled back through Website & Store → Site editor. Pathflow supplies the live vehicle picker, product catalog, product details, contact form and media feeds. Published pages load no GrapesJS components or branding. Use the Free Studio SDK license for one Pathflow editor hostname and up to 1,000 editor sessions per month. Configure `EXODUS_STUDIO_SDK_KEY` for the hosted editor. [Studio SDK licensing](https://app.grapesjs.com/docs-sdk/overview/licenses)

## 5. Website management and native lead intake

**CMS-01 · Internal Website area.** Staff edit pages, sections, navigation, footer, contact information, galleries, collections, FAQs, banners and SEO from Pathflow. Start with a controlled section library and form/schema editor suitable for Angular; do not import a React-only editor merely because Wheel Vault uses it. Keep content editing separate from code, payment rules and eligibility logic.

**CMS-02 · Publication.** Drafts, desktop/mobile preview, revision history, optimistic concurrency, publish/unpublish, optional scheduled publication and rollback. Draft preview is restricted and noindex. Record actor/time/version and validate links, required fields and media. Show where a shared section or form is used before changing it.

**LEAD-01 · Native contact form.** Use the existing lead domain/API with a versioned shared form definition, rendered directly by the website. Staff control labels, enabled fields, service choices, success copy and approved routing. Preserve the optional embed for other channels during migration.

**LEAD-02 · Fields and context.** The general Contact Us form requires name, email, a 17-character VIN and a message. Phone is optional. On submission, Pathflow looks up the VIN and saves it with the decoded year, make, model and trim on the lead and customer vehicle when available. If lookup fails, save the message and VIN for staff follow-up. Preserve applicable product or service context. Specific inquiries can include the configured budget prompt. Future contact workflows can add approved photo uploads, timeframe, contact preference and campaign context.

**LEAD-03 · Workflow.** Server resolves shop identity from an approved hostname/site mapping, validates and limits submissions, uses spam protection and deduplicates retries. Associate likely existing customers through current duplicate-review rules; do not silently merge ambiguous matches. Create the lead in the existing dashboard, notify assigned staff, record follow-up/owner and convert through quote/job workflows. Preserve submitted context and confirmation even if notification delivery fails.

**LEAD-04 · Consent.** Separate transactional contact, optional marketing email and optional SMS consent. No prechecked consent or conditioning a quote on marketing signup. Persist wording/version, channel, timestamp and source. Reuse suppression/STOP behavior and approved copy. File uploads use size/type checks and private access, not unrestricted public buckets.

## 6. Catalog, connections, fitment and stock

**CAT-01 · Canonical catalog.** Staff can create a product in **Website & Store → Products** with a name, brand, SKU, category, price, photo, fitment and optional stock. Manual creation makes a Parts Catalog record so the same part can be used in shop workflows. Separate brand, product family, exact sellable variant, category, asset, vehicle application, supplier, supplier offer and warehouse. Use stable IDs. Exact brand/manufacturer part is the matching basis; vendor SKU is a supplier-scoped alias. Ambiguous identities go to review. A product family may have many dimensions/finishes/options but checkout resolves an actual variant.

**CAT-02 · Publish rules.** Staff curate what is public. Imported items default to unpublished until identity, allowed sourcing, pricing, required specifications, media rights and shipping/fitment policy pass. Preserve editorial copy and manual exclusions across imports. Keep cost, supplier accounts, credentials, warehouse details and internal margins out of public APIs and search indexes.

**CON-01 · Connections area.** Extend the app's inventory/connector foundation into a single internal workspace for supplier catalog, price/stock, fitment, ordering, tracking, tax, shipping and messaging adapters. Each connection shows provider/account, environment, supported capabilities, enabled state, last verified source update, last successful import, next run, errors, incident owner and affected products/orders. “Connected” must not imply ordering capability.

**CON-02 · Setup and imports.** Support actual provider interfaces as needed: API, webhook, SFTP/FTP or CSV upload. Provide test connection, sample fetch, mapping preview, validation/quarantine, dry run, schedule, pause/retry and import history. Secrets are stored on the server with restricted access; show saved-reference status rather than secret values. Respect licensing, dealer access, rate limits and rights to cache/display media and fitment.

**CON-03 · Reliable publication.** Stage and validate files before updating public records. Use resumable background jobs and publish a valid generation. Replaying input must not duplicate products. Missing rows mean removal only after a complete validated full snapshot; a truncated or failed file cannot wipe the catalog. Protect against anomalous mass price/quantity changes and record source revisions.

**CON-04 · Supplier pilot.** Start with three dealer accounts. For each, record the supplier name and portal URL, the available catalog and inventory exports, integration documentation, technical contact, and test account options. Ask specifically whether a ZIP-based freight quote can be retrieved before an order is placed, whether it supports drop shipping and surcharges, and how tracking is returned. Check those capabilities against the account's actual permissions. Use a named, limited-access invite or a supervised portal session for discovery. Store integration credentials through the connector's secure setup.

#### Wheel Pros supplier pilot

- **Dealer access verified on December 10, 2026.** Exodus can browse products by vehicle, view wheel specs and inventory, see specials, and review purchase order references, invoices, and shipment tracking. The portal also links to a marketing asset library. [DealerlineX](https://dl.wheelpros.com/)
- **API access pending.** Wheel Pros documents warehouse inventory, product search, pricing, reports, ordering, and tracking. The Product Data Portal requires its own account, and Wheel Pros asks dealers to request API access at `data@wheelpros.com`. Request regular API access for the Exodus dealer account. [API catalog](https://developer.wheelpros.com/catalog) · [Getting started](https://developer.wheelpros.com/gettingStarted) · [Product Data Portal](https://data.wheelpros.com/)
- **SFTP file feed.** Partner documentation shows Wheel Pros-hosted SFTP delivery for CSV Tech Guide and Warehouse Feed exports in the Product Data Portal. Request production account access, a field list, refresh frequency, and one file from each export. Confirm product categories, pricing, image rights, vehicle applications, and warehouse coverage from the actual files. Use the file feed for the bulk catalog and inventory, and use the API for order submission and tracking as access permits. [Tech Guide setup](https://docs.convermax.com/integrations/set-up-wheel-pros-sftp-feed/) · [Warehouse Feed setup](https://dataheretothere.freshdesk.com/support/solutions/articles/69000834016-connecting-wheel-pros)
- **First import.** Compare a sample of Wheel Pros part numbers against the portal for wheel specs, vehicle fitment, available warehouse stock, and pricing. Confirm complete report fields, product photo permissions, and refresh frequency before publishing. Map dealer cost, MSRP, and MAP separately. Publish sale prices only after verifying that the price is approved for retail advertising.
- **Temporary local catalog.** Four wheel SKUs from the DealerlineX 2024 Ford Bronco Badlands fitment results are available for quote requests in the [local shop](http://localhost:4200/exodus?screen=shop). Staff can edit the listings in [Website & Store → Products](http://localhost:4200/website-store/products). Use the part number in DealerlineX to check availability and trade pricing when preparing a quote. Each listing includes the exact size, bolt pattern, offset, finish, and product photo. The year, make, and model filter shows the wheels under 2024 Ford Bronco, with the verified Badlands trim called out on the listing. [Fuel Talon](https://dl.wheelpros.com/us_en/fc901ba17856825.html) · [KMC Impact FFT](https://dl.wheelpros.com/us_en/km733bx17856825.html) · [Black Rhino Echo](https://dl.wheelpros.com/us_en/br032sd17856825.html) · [Black Rhino Tembo](https://dl.wheelpros.com/us_en/br037ax17856825.html)
- **Shipping.** Use Pathflow's configured ZIP rates for the pilot. Confirm whether Wheel Pros can return an account-specific drop-ship rate by ZIP before ordering, including fees and supported destinations. An existing third-party integration uses configured flat rates and receives actual freight cost later in the order flow. Validate automated ordering and tracking separately after read-only catalog and stock checks pass. [X-Cart Wheel Pros shipping documentation](https://support.x-cart.com/en/articles/10247931-connecting-to-wheel-pros-and-initial-setup)

**FIT-01 · Vehicle finder.** Year → make → model with dependent options; ask trim, engine, drivetrain, body, axle, brake package and modification details when needed. Save a visitor's selected vehicle and offer a customer garage. Reset invalid dependent choices and recheck cart eligibility when the vehicle changes. Support browsing without a vehicle and explicit universal products.

**FIT-02 · Evidence.** Inventory data alone cannot determine fitment. Import licensed product applications and retain source/revision/exclusions/required hardware. Show Confirmed fit, More details needed, Requires review, Does not fit, Unknown and Universal distinctly. Wheel size/bolt pattern alone is insufficient. Modified/lifted vehicles need category-specific rules and potentially specialist review; visual previews never establish fitment.

**FIT-03 · Consistency.** Apply the same eligibility service to search, variant selectors, cart, checkout and staff review. Filter exact variants before counting/pagination/sorting. Never show an incompatible variant's low price as the vehicle's price. Store vehicle and fitment evidence on each order; a later data correction preserves the snapshot and creates a review issue. Unknowns cannot be labeled confirmed fit.

**INV-01 · One stock model.** Sandbox checkout tracks reservations per inventory item. An abandoned pre-payment hold expires after five minutes. A payment in progress or awaiting confirmation retains its hold so staff can reconcile it. Staff can release confirmed test reservations in Orders. Link online variants to existing inventory item IDs and job-part demand. Separate local on-hand, reserved, available, incoming, supplier-reported and supplier-confirmed stock. Available-to-promise subtracts active reservations and safety buffers without counting the same physical stock twice. A quote does not reserve forever; define reservation expiry and cancellation/release behavior.

**INV-02 · Freshness and incidents.** Configure expected updates, time zone, grace period and maximum sellable age per source. Detect failed, stalled and missing runs independently of the import worker. An old re-downloaded file does not refresh stock. Alert staff when a required update fails or expires; exclude untrusted offers from sale, preserve evidence and continue only from independently verified eligible stock. A successful ping does not restore purchasing. A new validated source update is required.

**INV-03 · Existing sourcing rules.** Enforce brand-approved suppliers, direct-only manufacturers, part-level restrictions and supplier-specific SKUs on offer selection and PO release. No fallback to an unapproved supplier when setup is missing. Supplier selection balances valid stock, landed cost, freight, destination, minimum margin and lead time. Changing supplier cannot change the customer's exact part silently.

## 7. Shopping, product pages and checkout

**SHOP-01 · Listings.** Search names, brand, manufacturer part, SKU and useful synonyms. Facets include category, brand, fitment, price and verified availability plus relevant dimensions/finish/lift/axle/tire/load fields. Preserve filters in the URL and on back navigation. Show applied chips, result count, sorting, pagination and helpful empty/loading/error states. Do not load the entire catalog into the browser.

**SHOP-01a · Catalog browsing MVP.** Keep the year, make and model selector above the catalog. Provide desktop dropdowns and a mobile drawer for availability, minimum and maximum price, brand, make, model, lift height, lug pattern, size and offset. Keep search and category navigation, and show removable filter chips, a result count and sort by featured, name or price. Clear all keeps the selected vehicle. Staff can enter product filter values in Website & Store → Products. Use verified fitment, active storefront prices and tracked shop stock when available. [Owner’s shop reference](https://lc3bjj66xndv014g-83886669894.shopifypreview.com/collections/all)

**SHOP-02 · Product template.** Gallery, brand/model, exact variant/options, readable unit or set price, quantity, specs, selected vehicle and fitment status, stock/dispatch confidence, shipping/pickup, return/warranty notes, related hardware, installation option, FAQs and suitable related products. Changes to options update the real variant, price, stock and fitment together. Unknown installation cost leads to a quote rather than a hidden surcharge.

**SHOP-03 · Cart.** Guest cart with recoverable session; quantity/update/remove, exact variant and vehicle, unit/set labels, discount feedback, stock/fitment warnings, shipping estimate and installation intent. Mixed vehicles are explicit at line level or rejected with a clear explanation until supported. Reprice and revalidate at checkout; cart totals are not authoritative.

**PRICE-01 · Product sale prices.** Staff can enter or clear a sale price in Website & Store → Products. The sale price must be positive and below the regular retail price. Optional inclusive start and end dates use Central Time. The product cards and product page show the crossed-out regular price alongside the active price. Sorting, price filters, cart, and checkout use the active price. Checkout shows updated prices for review before charging and records the paid price on the order. Promo codes apply to the subtotal calculated at active prices.

**PRICE-02 · Supplier sale prices.** During supplier onboarding, map eligible advertised retail promotions as proposed sale prices with source and effective dates. Confirm price and publication rules, including any advertised price limits. Supplier cost discounts remain internal. A staff-set sale price takes precedence over an approved supplier promotion. An expired or inactive sale falls back to the regular price.

**PROMO-01 · Promo codes.** Staff create or edit a case-insensitive code with one percentage or one fixed USD discount and inclusive start and end dates in America/Chicago. The checkout accepts one code per order and caps the discount at the item subtotal. It checks the code again when placing the order and saves the code and discount on the sale.

**CHK-01 · Delivery and totals.** Guest checkout first; optional account afterward. Contact, billing/shipping addresses, valid delivery choices, local pickup and installation inquiry. Handle parcel, oversize/freight, hazardous or restricted items according to configured policies. Display merchandise, discounts, shipping, tax and final amount before purchase. Unknown freight requires a quote rather than a false fixed rate. Start with USD/US service area as a proposal; geography, tax and policies require business confirmation.

**CHK-02 · Configured shipping rates.** Staff manage named flat rates in Website & Store → Shipping. An enabled rate applies once per order when the destination matches a configured ZIP code or prefix and every item is marked eligible. A customer enters a five-digit US ZIP code, chooses a matching service, and enters the delivery address. Shop pickup remains available. Checkout recalculates shipping before payment and requires a new choice when a selected service is disabled or stops matching. The order and receipt preserve the selected service and charge. Promo codes apply to merchandise. Supplier quote integrations may offer additional services after verification.

The storefront preview shows the owner's free-shipping offer for orders of $99 or more in the lower 48 states. Checkout needs a corresponding threshold and separate rates for Motobilt and truck-freight items before the offer goes live.

**PAY-01 · Existing gateway.** Reuse existing location/tenant gateway configuration and hosted/tokenized card collection, payment operation ledger, refunds and reconciliation. Store money in integer minor units and explicit currency. Credentials and raw PAN/CVV never enter the app database, logs or local fixtures. Gateway setup stays in current Payment Gateways settings; Commerce references it.

**PAY-02 · Capture policy and recovery.** Confirm whether the merchant's existing gateway supports authorization-only, expiry, partial capture, void and refund. Adopt staff review before supplier release initially; select capture timing according to verified capabilities and business policy. Do not promise repeated captures against one authorization without processor support. Persist a payment intent/operation before sending a request. Unknown results remain pending for reconciliation; retries cannot charge twice. A browser success URL cannot mark an order paid. Verify and deduplicate provider callbacks or use trusted reconciliation if callbacks are unavailable.

**ORD-01 · Order records.** A completed product checkout creates a sales order in **Website & Store → Orders**. It creates no lead or quote. Quote requests from the website continue to feed the Leads queue. Snapshot customer/contact, vehicle evidence, exact parts/options/quantities, prices/discounts/tax/shipping, fulfillment choice and policy version. Separate sales order, payment operation, supplier PO, inventory movement, job and shipment, connected by stable line references. Retain an immutable event timeline. Editing catalog prices cannot rewrite placed order totals.

## 8. Operations, jobs and supplier fulfillment

**OPS-01 · Internal navigation.** **Website & Store** is the Pathflow sidebar entry. Its sections are **Overview**, **Orders**, **Products**, **Shipping**, **Website settings** and **Promotions**. **View website** opens the current address for the same workspace. **View owner preview** opens the isolated review site. Add Connections and Communications as those workflows are implemented. Reuse the existing Customers, Parts Catalog, Jobs, Purchase Orders, Messages and Payment Gateways areas.

**OPS-02 · Order workspace.** Show a red count of each admin’s unseen orders on **Website & Store** and **Orders**. Refresh the count every 30 seconds while signed in and after an order is viewed. Opening the list leaves the count intact. Opening an order clears its notification for that admin. The list shows order number, date, customer, total, payment and fulfillment. A row opens its order detail with item totals, delivery address, shipments, tracking and linked vendor references. Vendor links and statuses appear when a supplier integration supplies them. Later operations work adds payment and fitment exceptions, stock freshness and supplier readiness. Extend the detail with costs and margin for permitted staff, job links, fulfillment allocation, communications and history. Add approve, hold, request information and cancel actions with reasons and customer-facing messages. Surface unresolved fulfillment or payment results as exceptions.

**JOB-01 · Installation handoff.** “Install at Exodus” creates an installation request linked to the order, customer, vehicle and part lines. The team can prepare a separate labor estimate when installation pricing needs review. Staff confirm labor, scheduling and additional materials before promising an appointment. Reserve purchased parts against the resulting job. Track ordered/received/pulled/installed/returned through existing job-part workflows. Charge each purchased part once; a job can add labor or an authorized balance without rebilling the same product.

**SUP-01 · Staged supplier rollout.** D3 supports staff-operated purchasing using linked draft POs. D4 adds provider order submission only for vendors whose actual account, brand rules, endpoints and capabilities are verified. Expose quote/stock/order/acknowledgement/cancel/tracking capabilities individually. A staff “ordered” status is not proof a supplier accepted an order.

**SUP-02 · Submission and recovery.** Build POs by eligible supplier/warehouse and delivery destination. Recheck part, cost, stock, freight, address, margin and payment eligibility at release. Persist an operation ID and supplier correlation before submission. Handle accepted, rejected, partial, pending and unknown responses. After a timeout, look up/reconcile before retrying; route uncertain cases to staff. Record supplier order number and acknowledgements. Use an outbox/retry queue; a database transaction cannot roll back an external purchase.

**SUP-03 · Changes and fulfillment.** Support local stock, drop ship to customer, ship-to-shop for installation, backorders, split suppliers and multiple parcels per line. Supplier rejection, price change or alternative part creates an exception and customer approval where appropriate; do not substitute silently. Cancelling the retail order does not imply supplier cancellation succeeded. Track confirmation, return-to-supplier/restock obligations and related payment reversal separately.

**SHIP-01 · Tracking.** Attach carrier, tracking numbers, package/line quantity, origin, ETA, status, delivered time and provider event references. Support multiple shipments and partial delivery. Verify and deduplicate webhooks or poll within provider limits; tolerate out-of-order events. Show customer-safe milestones without cost/vendor-account information. Delivery exceptions create staff tasks. “Delivered” does not mean installed or job complete.

**SHIP-02 · Manual tracking.** Staff can add and update multiple tracking records on a shipping order with confirmed payment. Each manual record includes the carrier, tracking number, status, and optional tracking link and ETA. Supplier-managed records remain visible. Carrier updates, customer tracking notifications and label buying require the later fulfillment connections.

### Separate state dimensions

| Dimension | Suggested states |
| --- | --- |
| Sales order | Draft, submitted, under review, approved, on hold, cancelled, completed |
| Payment | Pending, authorized, captured, partially refunded, refunded, failed, unknown/reconciling, voided |
| Supplier purchase | Not required, draft, awaiting release, submitting, pending acknowledgement, accepted, partially accepted, rejected, unknown, cancel pending, cancelled |
| Fulfillment line/package | Unallocated, reserved, backordered, awaiting receipt, ready, shipped, partially delivered, delivered, pickup ready, collected, returned |
| Installation | Requested, quote needed, approved, scheduled, parts ready, in progress, installed, complete |

A paid order may still be under review or backordered. Avoid a single status that collapses all these dimensions. Derive customer-friendly order summaries from the underlying state and line quantities.

## 9. Communications, support and aftercare

**MSG-01 · Transactional automation.** Sandbox checkout records a single simulated receipt with the order reference, purchased items, promotion, final total and pickup details. A fully discounted order records an order confirmation. Versioned templates for inquiry received, order received, payment receipt, hold/action required, approval/cancellation, backorder, pickup ready, each shipment/tracking update, delivery, refund and return. Trigger from durable verified events with deduplication. Order acknowledgement and paid receipt use different wording. Send partial-shipment emails with the affected items. Provide retry, delivery/bounce status and a per-customer/order communication timeline.

**MSG-02 · Marketing.** Separate audience/consent records, unsubscribe/preferences, suppression and campaign permissions. Support useful vehicle/product/service segments, newsletter capture, campaign preview/test and performance reporting. Abandonment and promotional campaigns honor consent and approved policy. Transactional messages continue according to their purpose when marketing is unsubscribed. Choose an email provider based on actual capabilities and sender/domain authentication; the current messaging API is an integration foundation, not proof of commerce automation.

**RET-01 · Returns and warranty.** Customer request → staff assessment → RMA/instructions → receipt/inspection → approved restock/return-to-vendor/disposal → refund/exchange. Record line quantities, reason, shipping, restocking/service fees and refund allocation. Custom/installed/electrical/opened merchandise policies must be approved. A refund does not automatically put a part back into sellable inventory; warranties and returns are distinct workflows.

**ACC-01 · Customer access.** Reuse customer identities and existing portal patterns where practical; customers can view their orders, shipments, vehicles and requests. Guest order access uses a verified ownership check or expiring protected link, not a guessable order number. Keep shop-staff privileges separate from customer sign-in. Do not expose staff notes, supplier costs or another customer's details.

## 10. Architecture, quality and launch

**ARC-01 · Shared backend.** Extend Angular/Functions and the existing domain services first. Keep public website rendering and staff UI separate while using one authoritative catalog, order/stock/job model. Resolve public hostname/site to a server-approved tenant; never trust browser-supplied tenant or role fields. Every API enforces ownership, scope and permission. Use public-safe projections rather than exposing internal inventory endpoints directly.

**ARC-02 · Public rendering decision.** The current app is client rendered. Before SEO-sensitive production rollout, evaluate Angular SSR/prerender or a separately deployable public rendering layer over the same APIs. Record the choice; the layout preview does not settle architecture. Product, service and build pages need meaningful rendered content, stable URLs, metadata and navigable links. Do not prebuild every possible vehicle/filter combination.

**HOST-01 · Website settings.** Workspace admins can publish or pause their public website in **Website & Store → Website settings**. Pausing serves an offline screen and blocks new website submissions and checkouts. Staff retain access to the store and its records. Existing checkout status and payment reconciliation remain available.

**HOST-02 · Custom domain cutover.** Start with the current Pathflow website address. Staff can save a hostname draft and verify it with a workspace-specific TXT record while the existing website remains live. Configure `EXODUS_WEBSITE_DNS_TARGET` with the approved production storefront's Azure hostname before planning the switch. Connect the custom hostname and its certificate on that production host. At an approved cutover, verify DNS and HTTPS from Pathflow and explicitly select **Use custom domain**. Saving a draft and running checks leave the current website address in use. **Use temporary address** restores the Pathflow link. The DNS provider controls traffic changes and DNS rollback. [Azure custom domain migration](https://learn.microsoft.com/azure/static-web-apps/custom-domain#zero-downtime-migration)

The production storefront host must serve the customer hostname directly over HTTPS and connect to the existing production workspace. Azure's default-domain redirect applies to other domains on the same app, so verify the new serving path before updating any existing DNS. Keep the Pathflow staff address and the owner review site on their existing routes during preparation. [Azure default domain behavior](https://learn.microsoft.com/azure/static-web-apps/custom-domain-default)

**SEC-01 · Access and resilience.** Staff permissions for content editing/publication, catalog, connections, purchasing, orders, marketing and payments/refunds. Separate approval limits for refunds and price overrides. Audit consequential changes, restrict secrets, protect public endpoints with rate/abuse limits, sanitize rich text and uploads, and isolate tenant data. Backups, restoration rehearsal, monitoring, bounded retries and incident ownership are launch requirements. Keep payment reconciliation and order notifications running when campaigns/imports fail.

**SEO-01 · Migration and discovery.** Inventory current indexed URLs and media; implement one-to-one redirects and preserve valuable HEMI/regear content. Accurate page titles, canonical URLs, social images, sitemaps, LocalBusiness/Breadcrumb/Product data and policy/contact consistency. Product price/availability/schema must agree. Noindex draft/preview/private/cart/order routes and manage faceted URL crawl scope deliberately. Merchant feeds are optional later integrations, subject to current provider requirements.

**NFR-01 · Proposed budgets.** At the 75th percentile on representative mobile devices/connections, target LCP ≤2.5s, INP ≤200ms and CLS ≤0.1 for public pages. Target search/filter API p95 ≤700ms against an agreed representative catalog. Load-test catalog volume, concurrency and supplier latency before making scale claims. Optimize owned images, lazy-load lower content and avoid third-party scripts on the purchase path without a clear purpose.

**NFR-02 · Public access and 24/7 availability.** The production Exodus domain opens directly to the customer homepage. Anyone can browse services, builds, the shop and product pages, submit a quote request, and use guest checkout without a Pathflow account. A staff session expiring in the same browser must leave the customer-facing page available without a sign-in prompt. Staff pages enforce their own session timeout and permissions.

**NFR-03 · Continuity and recovery.** Deploy the public site independently of staff sign-in and serve the last published homepage, services and contact information through a CDN when app services are slow or down. Keep verified catalog content available read-only when practical. When authoritative fitment, prices, stock or payments cannot be verified, keep browsing available and clearly pause checkout with a retry or contact option. Preserve carts and reconcile pending payments before attempting another charge. Use health-checked releases, a tested rollback, and no planned customer-facing downtime. Confirm the production availability target and incident owner before launch. External checks from multiple locations monitor the homepage, shop, guest checkout entry and API readiness, and alert the assigned responder on failures, slow responses or unexpected sign-in redirects. Synthetic checks use no real charges or customer data.

**QA-01 · Meaningful acceptance.** Cover two shoppers competing for the last unit; job and website competing for stock; duplicate/reordered callbacks; unknown card/supplier results; stale inventory; incompatible/unknown/modified vehicle; variant switch; rejected/partial supplier PO; split shipment; pickup/install; partial refund/return; consent suppression; staff/customer/tenant permission denial; CMS rollback; migration URLs; desktop/mobile keyboard and assistive technology.

**ENV-01 · Modes.** Local fixtures, staging/sandbox and production have separate data/secrets/endpoints. Preview content is synthetic and marked. Existing customer/job data must not be used as public demo records. No live charges, supplier orders, marketing delivery or DNS changes are implied by design approval. Production launch uses the repository's release gates plus the commerce acceptance evidence above.

## 11. Initial domain and interface outline

| Domain | Records / relationships |
| --- | --- |
| Website | Site, Page, Section, Navigation, Media, Revision, FormDefinition, domain-to-tenant mapping |
| Leads | Existing Customer/Vehicle/Lead with InquiryContext, Consent, attachments and source references |
| Catalog | ProductFamily, Variant, Category, Brand, Asset, FitmentApplication, Publication, Collection |
| Integrations | Supplier, Connection, Capability, SecretReference, ImportRun, MappingVersion, Incident |
| Availability | SupplierOffer, Warehouse, StockSnapshot, Reservation, InventoryMovement linked to existing item/need |
| Commerce | Cart, CheckoutSession, SalesOrder, OrderLine, Review, PaymentOperation and invoice references |
| Operations | FulfillmentAllocation, existing PurchaseOrder/line, SupplierOperation, Shipment/package, Job/JobPart |
| Aftercare | Return/RMA, Refund, WarrantyCase, MessageEvent, Template, Campaign and Suppression |

Suggested public API families: site content and form schema; validated inquiry submission; vehicle options; bounded catalog search/product; cart/checkout; payment tokenization session; verified customer order/status. Suggested staff APIs: content revisions/publication, catalog mapping/publish, connections/import incidents, order review/routing and fulfillment/return operations. Exact routes/schema follow a technical design; do not expose these conceptual names as already implemented endpoints.

## 12. Decisions to resolve as work reaches them

These questions do not block the layout review or writing the website foundation.

1. Which visual direction and home/store elements should we retain? Final navigation labels and Employee of the Month placement?
2. Initial sellable categories, brands, supplier accounts, feed format, fitment provider/license and exact coverage? Who owns fitment review?
3. Which Exodus tenant/location and configured gateway should receive store payments? Confirm auth/capture policy, fees, deadlines and refund permissions with the existing processor.
4. Initial service area, shipping origins/carriers/freight/pickup choices, tax settings, returns/restocking and warranty policies?
5. Installation deposit/parts billing policy, scheduling expectations and handoff owner? Avoid double billing ordered parts.
6. Sender address/domain, current transactional delivery provider, marketing platform, consent wording and support coverage?
7. Who may publish pages, change prices, activate connections, release POs and issue refunds? Initial order review SLA?
8. Production host/domain plan, rendering/SEO approach, content migration, approved media and operating budget?

### Approval record

| Decision | Current status |
| --- | --- |
| PRD baseline | Draft v1.1 for owner review |
| Visual direction | Owner specified gold, black and reds. Revised website and store layouts are ready for review. |
| Website production implementation | Starts from approved layouts and D1 requirements |
| Public checkout | Pickup checkout verified against PayLynx sandbox. Live checkout awaits the payment, stock, shipping and tax launch gates. |
| Automated supplier purchasing | Deferred to D4 after connection validation |

Record later changes here with date, decision and affected requirement IDs. Keep this document as the requirements baseline; implementation status belongs in the design review/build evidence so planned work is never mistaken for completed functionality.
