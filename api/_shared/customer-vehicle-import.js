const { VEHICLE_FIELDS, readVehicles, storedVehicles, updateVehicles } = require("./customer-vehicles");

// Zigaflow customer tags describe vehicle types. They do not identify a specific
// model year, trim, VIN, or the exact number of vehicles a customer owns.
const vehicleTags = {
  "jeep jk wrangler (2007-18)": { vehicleMake: "Jeep", vehicleModel: "Wrangler JK", years: [2007, 2018] },
  "jeep jl wrangler (2018+)": { vehicleMake: "Jeep", vehicleModel: "Wrangler JL", years: [2018, Infinity] },
  "jeep gladiator": { vehicleMake: "Jeep", vehicleModel: "Gladiator" },
  "jeep tj": { vehicleMake: "Jeep", vehicleModel: "TJ" },
  "jeep lj": { vehicleMake: "Jeep", vehicleModel: "LJ" },
  "jeep xj": { vehicleMake: "Jeep", vehicleModel: "XJ" },
  "jeep yj": { vehicleMake: "Jeep", vehicleModel: "YJ" },
  "jeep cj": { vehicleMake: "Jeep", vehicleModel: "CJ" },
  "ford bronco": { vehicleMake: "Ford", vehicleModel: "Bronco" },
  "ford raptor": { vehicleMake: "Ford", vehicleModel: "Raptor" },
  "ford f-150": { vehicleMake: "Ford", vehicleModel: "F-150" },
  "ford f-250": { vehicleMake: "Ford", vehicleModel: "F-250" },
  "toyota": { vehicleMake: "Toyota" },
  "gmc/chevy": { vehicleMake: "GMC/Chevy" },
  "dodge ram": { vehicleMake: "Dodge/Ram" },
  "dodge/ram": { vehicleMake: "Dodge/Ram" },
  "ram": { vehicleMake: "Ram" }
};

function normalize(value) {
  return String(value ?? "").trim().toLowerCase().replace(/\s+/g, " ").replace(/[–—]/g, "-");
}

function splitTags(value) {
  return String(value ?? "").split(/[,;\r\n]+/).map(tag => tag.trim()).filter(Boolean);
}

function mergeImportedTags(current, incoming) {
  const saved = String(current ?? "").trim();
  const supplied = String(incoming ?? "").trim();
  if (!saved) return supplied;
  const seen = new Set(splitTags(saved).map(normalize));
  const additions = [];
  for (const tag of splitTags(supplied)) {
    const key = normalize(tag);
    if (!seen.has(key)) {
      additions.push(tag);
      seen.add(key);
    }
  }
  return additions.length ? [saved, ...additions].join(", ") : saved;
}

function makeGroup(value) {
  const make = normalize(value);
  if (["gmc", "chevy", "chevrolet", "gmc/chevy", "gmc/chevrolet"].includes(make)) return "gm";
  if (["dodge", "ram", "dodge ram", "dodge/ram"].includes(make)) return "dodge-ram";
  return make;
}

function representsTag(vehicle, candidate, tag) {
  const currentMake = makeGroup(vehicle.vehicleMake);
  const expectedMake = makeGroup(candidate.vehicleMake);
  const model = normalize(vehicle.vehicleModel);
  const expectedModel = normalize(candidate.vehicleModel);
  if (!currentMake && model === tag) return true;
  if (currentMake !== expectedMake) return false;
  if (!expectedModel || model === expectedModel || model === tag) return true;

  // A decoded Wrangler may use the generic model name. Its known year can
  // cover the tagged generation without introducing another vehicle.
  if (candidate.years && model === "wrangler") {
    const year = Number(vehicle.vehicleYear);
    return !year || (year >= candidate.years[0] && year <= candidate.years[1]);
  }
  if (expectedModel === "raptor" && normalize(vehicle.vehicleTrim).includes("raptor")) return true;
  return false;
}

function importedVehiclePatch(existing, source) {
  // Explicitly mapped fields and vehicle lists retain their existing behavior.
  if (Object.hasOwn(source, "vehicles") || VEHICLE_FIELDS.some(key => Object.hasOwn(source, key))) {
    return updateVehicles(existing, source);
  }
  const vehicles = readVehicles(existing);
  let changed = false;
  const tags = splitTags(source.tags).map(normalize);
  for (const tag of new Set(tags)) {
    const candidate = Object.hasOwn(vehicleTags, tag) ? vehicleTags[tag] : null;
    if (!candidate || vehicles.some(vehicle => representsTag(vehicle, candidate, tag))) continue;
    // Ranges are useful source metadata in Tags, not a specific model year.
    vehicles.push({ vehicleMake: candidate.vehicleMake, vehicleModel: candidate.vehicleModel || "" });
    changed = true;
  }
  return changed ? storedVehicles(readVehicles({ vehicles }), existing.primaryVehicleId) : {};
}

module.exports = { importedVehiclePatch, mergeImportedTags };
