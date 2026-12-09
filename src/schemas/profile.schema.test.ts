import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { profileUpdateSchema } from "./profile.schema";

const accepts = (body: unknown) => profileUpdateSchema.safeParse(body).success;

describe("profileUpdateSchema", () => {
  it("takes a name, company, phone and location, trimmed", () => {
    const parsed = profileUpdateSchema.parse({
      full_name: "  Dee Driver ",
      company_name: "Corner Box",
      phone: "+1 (416) 555-0100",
      address: "100 Queen St W, Toronto",
      lat: 43.6532,
      lng: -79.3832,
    });
    assert.equal(parsed.full_name, "Dee Driver");
    assert.equal(parsed.phone, "+1 (416) 555-0100");
  });

  it("refuses to change the email or the join date", () => {
    assert.equal(accepts({ email: "new@example.com" }), false);
    assert.equal(accepts({ created_at: "2020-01-01T00:00:00Z" }), false);
  });

  it("checks phone numbers", () => {
    assert.equal(accepts({ phone: "" }), true);
    assert.equal(accepts({ phone: "416.555.0100" }), true);
    assert.equal(accepts({ phone: "12345" }), false);
    assert.equal(accepts({ phone: "call me" }), false);
    assert.equal(accepts({ phone: "+1 234 567 890 123 456" }), false);
  });

  it("needs both coordinates or neither", () => {
    assert.equal(accepts({ lat: 43.65, lng: -79.38 }), true);
    assert.equal(accepts({ lat: null, lng: null }), true);
    assert.equal(accepts({ address: "Toronto" }), true);
    assert.equal(accepts({ lat: 43.65 }), false);
    assert.equal(accepts({ lat: 43.65, lng: null }), false);
    assert.equal(accepts({ lat: 91, lng: 0 }), false);
  });

  it("needs a name when one is sent", () => {
    assert.equal(accepts({ full_name: "   " }), false);
  });
});
