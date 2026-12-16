import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  boxesForQuantity,
  packageTypeForSize,
  packagesForBoxes,
  packagesForListing,
  packagesForProduct,
  tooBigForDelivery,
  type ListingPackaging,
} from "./productOrder.service";

const box = { length: 12, width: 8, height: 4, weight: 2 };

// A 16 × 12 × 10 in box that holds 10 lb.
const tenPounds = { length: 10, width: 16, height: 12, capacity: 10 };

describe("packagesForBoxes", () => {
  it("fills the seller's boxes and puts the rest in the last one", () => {
    const parcels = packagesForBoxes(tenPounds, 1, 25);
    assert.deepEqual(
      parcels.map((p) => p.weight_lbs),
      [10, 10, 5]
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

  it("keeps a pick-up order of more than six boxes as six stacks with the right total", () => {
    const parcels = packagesForBoxes(tenPounds, 1, 95);
    assert.equal(boxesForQuantity(10, 95), 10);
    assert.deepEqual(
      parcels.map((p) => p.package_height),
      [20, 20, 20, 20, 10, 10]
    );
    assert.equal(parcels.reduce((sum, p) => sum + p.weight_lbs, 0), 95);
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

describe("tooBigForDelivery", () => {
  it("lets one delivery take up to six boxes", () => {
    assert.equal(tooBigForDelivery(listing({}), 60), null);
  });

  it("says how much one delivery takes when the order needs more boxes", () => {
    assert.equal(tooBigForDelivery(listing({}), 61), "One delivery takes up to 6 of the seller's boxes, which is 60 lb.");
  });

  it("has no limit for a listing from before the shipping box", () => {
    assert.equal(tooBigForDelivery(listing({ box_capacity: null }), 500), null);
  });
});

describe("packagesForProduct", () => {
  it("makes one parcel per unit up to six", () => {
    const parcels = packagesForProduct(box, 3);
    assert.equal(parcels.length, 3);
    assert.ok(parcels.every((p) => p.weight_lbs === 2 && p.package_height === 4));
  });

  it("stacks extra units along the shortest side when there are more than six", () => {
    const parcels = packagesForProduct(box, 8);
    assert.equal(parcels.length, 6);
    assert.deepEqual(
      parcels.map((p) => p.package_height),
      [8, 8, 4, 4, 4, 4]
    );
    assert.equal(parcels.reduce((sum, p) => sum + p.weight_lbs, 0), 16);
  });

  it("counts a part unit as one", () => {
    assert.equal(packagesForProduct(box, 2.5).length, 3);
    assert.equal(packagesForProduct(box, 0.4).length, 1);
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
