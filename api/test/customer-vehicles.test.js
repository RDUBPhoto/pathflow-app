const test = require('node:test');
const assert = require('node:assert/strict');
const { readVehicles, updateVehicles, appendVehicle, mergeVehicles } = require('../_shared/customer-vehicles');

const first = { rowKey: 'existing', vin: '1FTFW1R60DFA00001', vehicleYear: '2013', vehicleMake: 'Ford', vehicleModel: 'Raptor', vehicleColor: '#ffffff', wheelTorque: '150 ft-lb' };

test('an existing legacy vehicle survives adding another vehicle with separate fitment', () => {
  const added = appendVehicle(first, { vin: '1FMDE5BH0MLA00001', vehicleYear: '2021', vehicleMake: 'Ford', vehicleModel: 'Bronco', vehicleColor: '#000000' });
  const customer = { ...first, ...added.patch };
  const vehicles = readVehicles(customer);
  assert.equal(vehicles.length, 2);
  assert.equal(customer.vin, first.vin);
  assert.equal(customer.vehicleModel, 'Raptor');
  assert.equal(vehicles[0].wheelTorque, '150 ft-lb');
  assert.equal(vehicles[1].wheelTorque, '');
  assert.equal(vehicles[1].vehicleColor, '#000000');
  assert.equal(added.vehicle.id, vehicles[1].id);
});

test('the same VIN is normalized and reused while equal descriptions with distinct VINs remain separate', () => {
  let customer = { ...first, ...appendVehicle(first, { ...first, vin: '1FMDE5BH0MLA00001' }).patch };
  const vehicles = readVehicles(customer);
  assert.equal(vehicles.length, 2);
  customer = { ...customer, ...appendVehicle(customer, { vin: ' 1fmde5bh0mla00001 ', vehicleTrim: 'Wildtrak' }).patch };
  assert.equal(readVehicles(customer).length, 2);
  assert.equal(readVehicles(customer)[1].id, vehicles[1].id);
  assert.equal(readVehicles(customer)[1].vehicleTrim, 'Wildtrak');
});

test('editing and removing one saved vehicle preserves the other and can change the primary', () => {
  const customer = { ...first, ...appendVehicle(first, { vehicleYear: '2024', vehicleMake: 'Toyota', vehicleModel: 'Tacoma' }).patch };
  const vehicles = readVehicles(customer);
  const edited = vehicles.map((vehicle, index) => index ? { ...vehicle, wheelTorque: '95 ft-lb' } : vehicle);
  const updated = updateVehicles(customer, { vehicles: edited, primaryVehicleId: vehicles[1].id });
  assert.equal(updated.vehicleModel, 'Tacoma');
  assert.equal(readVehicles(updated)[0].wheelTorque, first.wheelTorque);
  assert.equal(readVehicles(updated)[1].wheelTorque, '95 ft-lb');
  const removed = updateVehicles(updated, { vehicles: [edited[0]] });
  assert.equal(readVehicles(removed).length, 1);
  assert.equal(removed.vehicleModel, 'Raptor');
  const empty = updateVehicles(removed, { vehicles: [] });
  assert.equal(empty.vin, '');
  assert.deepEqual(readVehicles(empty), []);
});

test('customer merges retain vehicles from both records, and contact-only changes leave vehicles alone', () => {
  const merged = mergeVehicles(first, { rowKey: 'other', vin: '1FMDE5BH0MLA00001', vehicleYear: '2021', vehicleModel: 'Bronco' });
  assert.equal(readVehicles(merged).length, 2);
  assert.equal(merged.vin, first.vin);
  assert.deepEqual(updateVehicles(merged, { phone: '+15125550100' }), {});
});

test('a repeated vehicle description without its trim reuses the saved vehicle', () => {
  const customer = { rowKey: 'repeat', vehicleYear: '2021', vehicleMake: 'Jeep', vehicleModel: 'Wrangler', vehicleTrim: 'Sport' };
  const added = appendVehicle(customer, { vehicleYear: '2021', vehicleMake: 'Jeep', vehicleModel: 'Wrangler' });
  assert.equal(readVehicles(added.patch).length, 1);
  assert.equal(added.vehicle.vehicleTrim, 'Sport');
});

test('merging the same vehicle keeps existing details while filling missing fields', () => {
  const merged = mergeVehicles(first, { ...first, rowKey: 'duplicate', wheelTorque: 'older value', vehicleTrim: 'SVT' });
  assert.equal(readVehicles(merged).length, 1);
  assert.equal(merged.wheelTorque, first.wheelTorque);
  assert.equal(merged.vehicleTrim, 'SVT');
});

const { importedVehiclePatch } = require('../_shared/customer-vehicle-import');

test('Zigaflow vehicle tags preserve generation, partial makes, and distinct vehicles without guessing years', () => {
  const tags = 'Jeep JK Wrangler (2007-18), Jeep JL Wrangler (2018+), Ford F-250, Toyota, GMC/Chevy, Dodge RAM, Diesel, Other';
  const patch = importedVehiclePatch({}, { tags });
  const vehicles = readVehicles(patch);
  assert.deepEqual(vehicles.map(({ vehicleMake, vehicleModel }) => [vehicleMake, vehicleModel]), [
    ['Jeep', 'Wrangler JK'], ['Jeep', 'Wrangler JL'], ['Ford', 'F-250'], ['Toyota', ''], ['GMC/Chevy', ''], ['Dodge/Ram', '']
  ]);
  assert.ok(vehicles.every(vehicle => !vehicle.vehicleYear && !vehicle.vin));
  assert.equal(patch.vehicleModel, 'Wrangler JK');
  assert.deepEqual(importedVehiclePatch(patch, { tags }), {});
  assert.deepEqual(importedVehiclePatch({}, { tags: 'Diesel, Other, Unrecognized tag' }), {});
});

test('matching imported vehicle types keep existing decoded details and explicit fields take precedence', () => {
  const existing = { rowKey: 'decoded', vin: '1C4HJXDG5LW000001', vehicleYear: '2020', vehicleMake: 'Jeep', vehicleModel: 'Wrangler', vehicleTrim: 'Sport' };
  const patch = importedVehiclePatch(existing, { tags: 'Jeep JL Wrangler (2018+), Jeep Gladiator' });
  assert.equal(readVehicles(patch).length, 2);
  assert.equal(patch.vin, existing.vin);
  assert.equal(patch.vehicleTrim, existing.vehicleTrim);
  assert.equal(patch.primaryVehicleId, 'legacy-decoded');
  const explicit = importedVehiclePatch({}, { tags: 'Ford Bronco', vehicleMake: 'Jeep', vehicleModel: 'Gladiator', vehicleYear: '2023' });
  assert.equal(readVehicles(explicit).length, 1);
  assert.equal(explicit.vehicleModel, 'Gladiator');
  assert.equal(explicit.vehicleYear, '2023');
});

test('the customer import endpoint merges repeated rows and can be rerun without duplicating tagged vehicles', async t => {
  const { TableClient } = require('../_shared/table-client');
  const previousStorage = process.env.STORAGE_CONNECTION_STRING;
  process.env.STORAGE_CONNECTION_STRING = 'UseDevelopmentStorage=true';
  t.after(() => {
    if (previousStorage === undefined) delete process.env.STORAGE_CONNECTION_STRING;
    else process.env.STORAGE_CONNECTION_STRING = previousStorage;
  });
  const entities = new Map();
  t.mock.method(TableClient, 'fromConnectionString', () => ({
    async createTable() {},
    async *listEntities() { for (const entity of entities.values()) yield { ...entity }; },
    async upsertEntity(entity) {
      entities.set(entity.rowKey, { ...entities.get(entity.rowKey), ...entity });
    }
  }));
  t.mock.method(require('../_shared/auth'), 'requirePrincipal', async () => ({ userId: 'import-test' }));
  const handler = require('../customers');
  const headers = { 'x-tenant-id': 'import-test' };
  async function request(method, body) {
    const context = { log: { error(error) { throw error; } } };
    await handler(context, { method, headers, body });
    assert.equal(context.res.status, 200);
    return context.res.body;
  }
  const identity = { firstName: 'Sample', lastName: 'Customer', email: 'sample@example.test' };
  const rows = [
    { ...identity, tags: 'Jeep Gladiator', contactTags: 'Other' },
    { ...identity, tags: 'Ford Bronco, Diesel' },
    { ...identity, tags: 'Jeep TJ, Jeep Gladiator' }
  ];
  const result = await request('POST', { op: 'import', rows });
  assert.deepEqual(result, { ok: true, created: 1, updated: 2, skipped: 0, errors: [] });
  const [customer] = await request('GET');
  assert.equal(customer.tags, 'Jeep Gladiator, Ford Bronco, Diesel, Jeep TJ');
  assert.equal(customer.contactTags, 'Other');
  assert.deepEqual(customer.vehicles.map(vehicle => vehicle.vehicleModel), ['Gladiator', 'Bronco', 'TJ']);
  assert.equal(customer.vehicleModel, 'Gladiator');
  const again = await request('POST', { op: 'import', rows });
  assert.deepEqual(again, { ok: true, created: 0, updated: 0, skipped: 3, errors: [] });
  const [saved] = await request('GET');
  assert.deepEqual(saved.vehicles, customer.vehicles);
  assert.equal(entities.size, 1);
});
