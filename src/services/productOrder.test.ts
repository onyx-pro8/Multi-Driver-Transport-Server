import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { packageTypeForSize, packagesForProduct } from "./productOrder.service";

const box = { length: 12, width: 8, height: 4, weight: 2 };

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
