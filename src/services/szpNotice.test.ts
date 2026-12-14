import assert from "node:assert/strict";
import { afterEach, beforeEach, mock, test } from "node:test";

// Nothing here may reach a real database or a real SZP: both are mocked.
process.env.DATABASE_URL = "postgresql://nobody:nothing@127.0.0.1:1/none";
process.env.SZP_API_URL = "https://szp.example.test/";
process.env.SZP_CONNECT_URL = "https://szp-site.example.test/connect";
process.env.SZP_CLIENT_ID = "mdtms";
process.env.SZP_CLIENT_SECRET = "test-secret";
process.env.MDTMS_PUBLIC_URL = "https://mdtms.example.test/";

const notice = { user_id: 7, title: "New order #12", body: "Ann ordered 2 kg of Rice.", path: "/orders/12" };

type Pool = { query: (sql: string, params?: unknown[]) => Promise<{ rows: unknown[] }> };
let subject: string | null;

beforeEach(async () => {
  subject = "42";
  const { pool } = await import("../database");
  mock.method(pool as unknown as Pool, "query", async () => ({ rows: [{ szp_subject_id: subject }] }));
  mock.method(console, "error", () => undefined);
  mock.method(console, "warn", () => undefined);
});
afterEach(() => mock.restoreAll());

function mockFetch(reply: () => Promise<Response>) {
  return mock.method(globalThis, "fetch", reply as typeof fetch);
}

test("sends the order to the linked SZP account with a link to the order", async () => {
  const { sendSzpNotice } = await import("./szpNotice.service");
  const sent = mockFetch(async () => Response.json({ message_id: "a", delivered: true }));
  assert.equal(await sendSzpNotice(notice), true);
  const [url, init] = sent.mock.calls[0].arguments as [string, RequestInit];
  assert.equal(url, "https://szp.example.test/mdtms/notify");
  assert.deepEqual(JSON.parse(String(init.body)), {
    client_id: "mdtms",
    client_secret: "test-secret",
    subject_id: "42",
    text: "New order #12\nAnn ordered 2 kg of Rice.",
    link_url: "https://mdtms.example.test/orders/12",
    link_label: "View order",
  });
});

test("sends nothing for an account that is not linked to SZP", async () => {
  const { sendSzpNotice } = await import("./szpNotice.service");
  subject = null;
  const sent = mockFetch(async () => Response.json({}));
  assert.equal(await sendSzpNotice(notice), false);
  assert.equal(sent.mock.callCount(), 0);
});

test("never throws when SZP is down or refuses", async () => {
  const { sendSzpNotice } = await import("./szpNotice.service");
  mockFetch(async () => {
    throw new Error("connect ECONNREFUSED");
  });
  assert.equal(await sendSzpNotice(notice), false);
  mock.method(globalThis, "fetch", (async () => Response.json({ message: "no" }, { status: 404 })) as typeof fetch);
  assert.equal(await sendSzpNotice(notice), false);
});
