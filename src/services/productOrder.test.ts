import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  describePackages,
  parseOrderPackagesFromStorage,
  rollupOrderTotalsFromPackages,
  totalPackageFactorForEntries,
} from "../models/package.model";
import {
  packageTypeForSize,
  packagesForBoxes,
  packagesForListing,
  packagesForProduct,
  type ListingPackaging,
} from "./productOrder.service";

const box = { length: 12, width: 8, height: 4, weight: 2 };

// A 16 × 12 × 10 in box that holds 10 lb.
const tenPounds = { length: 10, width: 16, height: 12, capacity: 10 };

describe("packagesForBoxes", () => {
  it("fills the seller's boxes and puts the rest in the last one", () => {
    const parcels = packagesForBoxes(tenPounds, 1, 25);
    assert.deepEqual(
      parcels.map((p) => [p.count ?? 1, p.weight_lbs]),
      [[2, 10], [1, 5]]
    );
    assert.ok(parcels.every((p) => p.package_length === 16 && p.package_width === 12 && p.package_height === 10));
  });

  it("sends a small order in one box", () => {
    assert.deepEqual(
      packagesForBoxes(tenPounds, 1, 2.5).map((p) => p.weight_lbs),
      [2.5]
    );
  });

  it("weighs count units by the seller's weight for one", () => {
    const meals = packagesForBoxes({ length: 14, width: 10, height: 6, capacity: 6 }, 1.5, 8);
    assert.deepEqual(
      meals.map((p) => p.weight_lbs),
      [9, 3]
    );
  });

  it("takes any number of boxes", () => {
    const [full, ...rest] = packagesForBoxes(tenPounds, 1, 2000);
    assert.deepEqual([full.count, full.weight_lbs, full.package_height, rest.length], [200, 10, 10, 0]);
    // Quantities that a computer cannot write exactly still fill whole boxes.
    assert.deepEqual(packagesForBoxes({ ...tenPounds, capacity: 0.1 }, 1, 0.3).map((p) => p.count), [3]);
  });
});

describe("the totals of an order", () => {
  const order = packagesForBoxes(tenPounds, 1, 95);

  it("weighs and prices every box", () => {
    assert.equal(rollupOrderTotalsFromPackages(order).weight_lbs, 95);
    // 16 × 12 × 10 in is a medium package, factor 0.05.
    assert.equal(packageTypeForSize(16, 12, 10), "medium");
    assert.equal(totalPackageFactorForEntries(order), 0.5);
  });

  it("says how many packages there are of each size", () => {
    assert.equal(describePackages(order), "10 packages of 16 × 12 × 10 in");
    assert.equal(describePackages(packagesForBoxes(tenPounds, 1, 4)), "16 × 12 × 10 in");
    const small = { package_type: "small" as const, weight_lbs: 1, package_length: 8, package_width: 6, package_height: 4 };
    assert.equal(describePackages([...order, small]), "10 packages of 16 × 12 × 10 in · 1 package of 8 × 6 × 4 in");
  });

  it("is read back from the database with its counts, and older orders without them", () => {
    assert.deepEqual(parseOrderPackagesFromStorage(JSON.parse(JSON.stringify(order))), order);
    const older = Array.from({ length: 6 }, () => ({ ...order[1] }));
    assert.equal(describePackages(parseOrderPackagesFromStorage(older)), "6 packages of 16 × 12 × 10 in");
  });
});

const listing = (more: Partial<ListingPackaging>): ListingPackaging => ({
  unit: "lb",
  unit_length_in: null,
  unit_width_in: null,
  unit_height_in: null,
  unit_weight_lbs: null,
  box_length_in: 16,
  box_width_in: 12,
  box_height_in: 10,
  box_capacity: 10,
  ...more,
});

describe("packagesForListing", () => {
  it("weighs lb and kg by the unit itself", () => {
    assert.equal(packagesForListing(listing({}), 4)[0].weight_lbs, 4);
    assert.equal(packagesForListing(listing({ unit: "kg", box_capacity: 5 }), 2)[0].weight_lbs, 4.409);
  });

  it("uses the size of one unit for a listing from before the shipping box", () => {
    const older = listing({
      unit: "box",
      unit_length_in: 12,
      unit_width_in: 8,
      unit_height_in: 4,
      unit_weight_lbs: 2,
      box_length_in: null,
      box_width_in: null,
      box_height_in: null,
      box_capacity: null,
    });
    assert.deepEqual(packagesForListing(older, 8), packagesForProduct(box, 8));
  });
});

describe("packagesForProduct", () => {
  it("makes one package per unit, and counts a part unit as one", () => {
    const countOf = (quantity: number) => packagesForProduct(box, quantity).map((p) => [p.count ?? 1, p.weight_lbs, p.package_height]);
    assert.deepEqual(countOf(8), [[8, 2, 4]]);
    assert.deepEqual(countOf(2.5), [[3, 2, 4]]);
    assert.deepEqual(countOf(0.4), [[1, 2, 4]]);
  });

  it("keeps the two longest sides as length and width", () => {
    const [parcel] = packagesForProduct({ length: 4, width: 12, height: 8, weight: 1 }, 1);
    assert.deepEqual([parcel.package_length, parcel.package_width, parcel.package_height], [12, 8, 4]);
  });
});

describe("packageTypeForSize", () => {
  it("grows with volume", () => {
    assert.equal(packageTypeForSize(4, 4, 4), "extra_small");
    assert.equal(packageTypeForSize(12, 8, 4), "small");
    assert.equal(packageTypeForSize(12, 12, 12), "medium");
    assert.equal(packageTypeForSize(40, 40, 40), "extra_large");
  });
});
