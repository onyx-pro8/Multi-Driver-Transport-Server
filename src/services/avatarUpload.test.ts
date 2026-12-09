import { beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  cloudinaryConfig,
  cloudinarySignature,
  createAvatarUploadTicket,
  isOwnAvatarUrl,
} from "./avatarUpload.service";

const SETTINGS = [
  "CLOUDINARY_URL",
  "CLOUDINARY_CLOUD_NAME",
  "CLOUDINARY_API_KEY",
  "CLOUDINARY_API_SECRET",
  "CLOUDINARY_AVATAR_FOLDER",
  "CLOUDINARY_API_BASE",
  "CLOUDINARY_DELIVERY_BASE",
];

function useSettings(values: Record<string, string>): void {
  for (const key of SETTINGS) delete process.env[key];
  Object.assign(process.env, values);
}

describe("cloudinarySignature", () => {
  it("matches the worked example in Cloudinary's documentation", () => {
    const signature = cloudinarySignature(
      { timestamp: "1315060510", public_id: "sample_image", eager: "w_400,h_300,c_pad|w_260,h_200,c_crop" },
      "abcd"
    );
    assert.equal(signature, "bfd09f95f331f558cbd1320e67aa8d488770583e");
  });
});

describe("cloudinaryConfig", () => {
  it("reads the CLOUDINARY_URL the Cloudinary console shows", () => {
    assert.deepEqual(cloudinaryConfig({ CLOUDINARY_URL: "cloudinary://123456:s3cr%2Ft@demo-cloud" }), {
      cloudName: "demo-cloud",
      apiKey: "123456",
      apiSecret: "s3cr/t",
      apiBase: "https://api.cloudinary.com",
      deliveryBase: "https://res.cloudinary.com",
      folder: "mdtms/avatars",
    });
  });

  it("reads the three separate settings", () => {
    const config = cloudinaryConfig({
      CLOUDINARY_CLOUD_NAME: "demo",
      CLOUDINARY_API_KEY: "key",
      CLOUDINARY_API_SECRET: "secret",
      CLOUDINARY_API_BASE: "http://localhost:55998/",
    });
    assert.equal(config?.cloudName, "demo");
    assert.equal(config?.apiBase, "http://localhost:55998");
  });

  it("stays off until every part is set", () => {
    assert.equal(cloudinaryConfig({}), null);
    assert.equal(cloudinaryConfig({ CLOUDINARY_CLOUD_NAME: "demo", CLOUDINARY_API_KEY: "key" }), null);
    assert.equal(cloudinaryConfig({ CLOUDINARY_URL: "https://demo" }), null);
  });
});

describe("profile photo uploads", () => {
  beforeEach(() => useSettings({ CLOUDINARY_URL: "cloudinary://key:secret@demo", CLOUDINARY_AVATAR_FOLDER: "/staging/avatars/" }));

  it("signs an upload into the account's own photo slot", () => {
    const now = Date.UTC(2026, 11, 9);
    const ticket = createAvatarUploadTicket(42, now);
    assert.ok(ticket);
    assert.equal(ticket.upload_url, "https://api.cloudinary.com/v1_1/demo/image/upload");
    const { api_key, signature, ...signed } = ticket.fields;
    assert.equal(api_key, "key");
    assert.equal(signed.public_id, "staging/avatars/user_42");
    assert.equal(signed.timestamp, String(now / 1000));
    assert.equal(signature, cloudinarySignature(signed, "secret"));
  });

  it("accepts only the account's own uploaded photo", () => {
    const own = "https://res.cloudinary.com/demo/image/upload/v1765238400/staging/avatars/user_42.jpg";
    assert.equal(isOwnAvatarUrl(42, own), true);
    for (const url of [
      own.replace("user_42", "user_7"),
      own.replace("user_42", "user_420"),
      own.replace("/demo/", "/other/"),
      own.replace("res.cloudinary.com", "evil.example"),
      own.replace("https:", "http:"),
      `${own}?x=1`,
      own.replace(".jpg", ".svg"),
      own.replace("v1765238400/", ""),
      "https://res.cloudinary.com/demo/image/upload/v1/staging/avatars/user_7.jpg/../user_42.jpg",
      "javascript:alert(1)",
    ]) {
      assert.equal(isOwnAvatarUrl(42, url), false, url);
    }
  });

  it("issues nothing when uploads are not set up", () => {
    useSettings({});
    assert.equal(createAvatarUploadTicket(42), null);
    assert.equal(isOwnAvatarUrl(42, "https://res.cloudinary.com/demo/image/upload/v1/mdtms/avatars/user_42.jpg"), false);
  });
});
