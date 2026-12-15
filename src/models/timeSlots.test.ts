import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { buyerSlots, normalizeOfferSlots } from "./mdtms.model";

describe("the seller's time slots", () => {
  it("keeps the clock slots in day order, and Anytime alone", () => {
    assert.deepEqual(normalizeOfferSlots(["evening", "morning", "evening"]), ["morning", "evening"]);
    assert.deepEqual(normalizeOfferSlots(["noon", "anytime"]), ["anytime"]);
    assert.deepEqual(normalizeOfferSlots([]), ["anytime"]);
    assert.deepEqual(normalizeOfferSlots(["lunch"]), ["anytime"]);
  });

  it("lets the buyer choose only from the seller's slots", () => {
    assert.deepEqual(buyerSlots(["noon"]), ["noon"]);
    assert.deepEqual(buyerSlots(["evening", "morning"]), ["morning", "evening"]);
  });

  it("lets the buyer choose any slot when the seller offers the whole day", () => {
    assert.deepEqual(buyerSlots(["anytime"]), ["morning", "noon", "evening", "anytime"]);
    assert.deepEqual(buyerSlots(["morning", "noon", "evening"]), ["morning", "noon", "evening", "anytime"]);
  });
});
