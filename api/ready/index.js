const { TableClient, checkSqlReadiness } = require('../_shared/table-client');

module.exports = async function (context) {
  const started = Date.now();
  try {
    const storefrontTenant = process.env.EXODUS_STOREFRONT_TENANT_ID;
    if (process.env.DATA_BACKEND === 'table' && storefrontTenant) {
      const tenants = TableClient.fromConnectionString(process.env.STORAGE_CONNECTION_STRING, 'tenants');
      await tenants.getEntity('v1', storefrontTenant);
    } else {
      await checkSqlReadiness();
    }
    context.res = {
      status: 200,
      headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
      body: { ok: true, database: 'ready', durationMs: Date.now() - started }
    };
  } catch (_) {
    // Do not disclose connection strings, infrastructure names, or SQL errors.
    context.res = {
      status: 503,
      headers: { 'content-type': 'application/json', 'cache-control': 'no-store', 'retry-after': '5' },
      body: { ok: false, database: 'unavailable' }
    };
  }
};
