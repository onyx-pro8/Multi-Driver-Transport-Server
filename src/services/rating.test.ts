import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { legsText } from "./rating.service";

describe("rating targets", () => {
  it("says which legs a driver carried", () => {
    assert.equal(legsText([0], 1), "The whole way");
    assert.equal(legsText([1], 3), "Leg 2 of 3");
    assert.equal(legsText([2, 0], 3), "Legs 1 and 3 of 3");
    assert.equal(legsText([3, 0, 1], 4), "Legs 1, 2 and 4 of 4");
    assert.equal(legsText([1, 1], 2), "Leg 2 of 2");
  });
});
