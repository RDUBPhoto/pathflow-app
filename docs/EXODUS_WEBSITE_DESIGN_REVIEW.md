# Exodus website design review

December 9, 2026 · Revision 2 · Layout review pending

The revised design uses the gold Exodus logo, black navigation and a shop red headline panel with an existing Exodus photo. Warm white keeps the catalog readable. The homepage copy names the actual services and puts the vehicle finder directly below the lead photo. The gallery and shop services use original Exodus photography.

Open `/website-preview` in the local application and select **Website**, **Store**, **Product** or **In the app**. The review tabs sit above the proposed public navigation.

The top menu follows the [shop owner's Shopify preview](https://lc3bjj66xndv014g-83886669894.shopifypreview.com/): Services, Builds, Videos, Reviews, Shop and Contact. Shop opens the catalog with year, make and model controls above the results. The Free quote button opens the quote form.

- **Website** shows the build gallery, services, native quote form and year, make and model selection.
- **Store** keeps the selected vehicle visible and offers category, brand, price, part number and text search. Product cards use manufacturer examples, short specifications and labeled sample prices.
- **Product** uses one page layout for each part, with part numbers, fitment, delivery, pickup, installation and a sample cart. Manufacturer photos can show other configurations of the same part family.
- **In the app** shows the planned website editor, connections area and order workspace.

The [PRD](EXODUS_WEBSITE_COMMERCE_PRD.md) covers production catalog and commerce integration. The preview runs on sample data. The photos are documented in [asset sources](exodus-preview-sources.json). Confirm catalog image rights and exact variant photography before launch.

The browser review covered 1440px desktop and 390px phone layouts, navigation, quote form, vehicle selection, brand and part-number filters, and cart quantity and totals. The Angular production build passed with existing unrelated warnings.
