// Node 24 strips types natively, so the .ts module imports directly. A real local server stands in for the
// newsletter platform, so every timeout here is one fetch actually honours.

import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { listFiles, webRoot } from "./check-content.mjs";
import { addToNewsletter, clientIp } from "../src/lib/newsletter.ts";

const source = (rel) => fs.readFileSync(path.join(webRoot, rel), "utf8");

const SIGNUP = {
  email: "jane@company.com",
  ip: "203.0.113.7",
  tags: ["waitlist"],
  source: "rightmodeler.com/waitlist",
};
const CONTACT = {
  id: "c1",
  email: "jane@company.com",
  newsletterId: "n1",
  created: true,
  inbox: null,
};

let server;
let platform;
let reply;
const requests = [];

const json = (status, body) => (req, res) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};
const platformError = (status, code, message, reason) =>
  json(status, { error: { code, message, ...(reason ? { reason } : {}) } });

before(async () => {
  server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      requests.push({
        method: req.method,
        url: req.url,
        headers: req.headers,
        body: raw,
      });
      reply(req, res);
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  platform = `http://127.0.0.1:${server.address().port}`;
});

after(() => {
  server.closeAllConnections();
  server.close();
});

beforeEach((t) => {
  requests.length = 0;
  reply = json(201, { ...CONTACT, status: "active" });
  process.env.NEWSLETTER_API_URL = platform;
  process.env.NEWSLETTER_API_KEY = "key_signups_only";
  process.env.NEWSLETTER_ID = "rightmodeler";
  // Failures are logged for the owner; keep them out of the test output and count them instead.
  t.mock.method(console, "error", () => {});
});

const logged = () => console.error.mock.callCount();

test("a new contact is subscribed, through one request with the key, the newsletter and the signup", async () => {
  assert.deepEqual(await addToNewsletter(SIGNUP), { outcome: "subscribed" });
  assert.equal(requests.length, 1);
  const [sent] = requests;
  assert.equal(sent.method, "POST");
  assert.equal(sent.url, "/api/v1/contacts");
  assert.equal(sent.headers.authorization, "Bearer key_signups_only");
  assert.equal(sent.headers["content-type"], "application/json");
  assert.deepEqual(JSON.parse(sent.body), {
    newsletter: "rightmodeler",
    ...SIGNUP,
    resubscribe: true,
  });
  assert.equal(logged(), 0);
});

test("a signup asks to resubscribe, and leaves out what it does not have", async () => {
  await addToNewsletter({
    email: "jane@company.com",
    source: "rightmodeler.com/footer",
  });
  assert.deepEqual(JSON.parse(requests[0].body), {
    newsletter: "rightmodeler",
    email: "jane@company.com",
    source: "rightmodeler.com/footer",
    resubscribe: true,
  });
});

test("someone who unsubscribed and signs up again is told to confirm", async () => {
  reply = json(200, { ...CONTACT, created: false, status: "pending" });
  assert.deepEqual(await addToNewsletter(SIGNUP), { outcome: "confirm" });
  assert.equal(logged(), 0);
});

test("a pending contact is told to confirm, whether new or already on the list", async () => {
  for (const status of [201, 200]) {
    reply = json(status, { ...CONTACT, status: "pending" });
    assert.deepEqual(await addToNewsletter(SIGNUP), { outcome: "confirm" });
  }
});

test("an address already on the list and active stays subscribed", async () => {
  reply = json(200, { ...CONTACT, created: false, status: "active" });
  assert.deepEqual(await addToNewsletter(SIGNUP), { outcome: "subscribed" });
});

for (const status of ["unsubscribed", "dormant", "bounced", "complained"]) {
  test(`a contact who is ${status} is refused, though the platform answers 200`, async () => {
    reply = json(200, { ...CONTACT, created: false, status });
    assert.deepEqual(await addToNewsletter(SIGNUP), { outcome: "refused" });
    assert.equal(logged(), 0);
  });
}

test("an address the platform rejects is refused with its words for the visitor", async () => {
  reply = platformError(
    400,
    "validation_failed",
    "Did you mean jane@gmail.com?",
    "address_rejected",
  );
  assert.deepEqual(await addToNewsletter(SIGNUP), {
    outcome: "refused",
    message: "Did you mean jane@gmail.com?",
  });
  assert.equal(logged(), 0);
});

test("a rejected address without a message is still refused", async () => {
  reply = json(400, {
    error: { code: "validation_failed", reason: "address_rejected" },
  });
  assert.deepEqual(await addToNewsletter(SIGNUP), { outcome: "refused" });
});

test("too many signups from one visitor is limited, not unavailable", async () => {
  reply = platformError(
    429,
    "rate_limited",
    "Too many signups from this visitor, try again later",
  );
  assert.deepEqual(await addToNewsletter(SIGNUP), { outcome: "limited" });
});

const OUR_MISTAKES = [
  [
    platformError(
      400,
      "validation_failed",
      "tags.0: too long",
      "invalid_request",
    ),
    "a request the platform calls invalid",
  ],
  [
    platformError(401, "unauthorized", "Send a valid API key"),
    "a key it does not know",
  ],
  [
    platformError(403, "forbidden", "a signups only key can only add contacts"),
    "a key that may not add contacts",
  ],
  [
    platformError(404, "not_found", "Newsletter not found"),
    "a newsletter it does not have",
  ],
  [platformError(500, "internal_error", "Something went wrong"), "a 500"],
  [platformError(503, "unavailable", "A service didn't answer"), "a 503"],
  [
    (req, res) => {
      res.writeHead(502, { "content-type": "text/html" });
      res.end("<html><body>Bad gateway</body></html>");
    },
    "an HTML 502 from a proxy",
  ],
  [
    (req, res) => {
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<!doctype html><title>Some other site</title>");
    },
    "a 200 that is not the platform's answer",
  ],
  [json(201, { id: "c1" }), "a 2xx without a contact status"],
];

for (const [handler, why] of OUR_MISTAKES) {
  test(`${why} is unavailable to the visitor and logged for the owner`, async () => {
    reply = handler;
    assert.deepEqual(await addToNewsletter(SIGNUP), { outcome: "unavailable" });
    assert.equal(logged(), 1);
  });
}

for (const name of [
  "NEWSLETTER_API_URL",
  "NEWSLETTER_API_KEY",
  "NEWSLETTER_ID",
]) {
  test(`without ${name} nothing is sent and the signup is unavailable`, async () => {
    delete process.env[name];
    assert.deepEqual(await addToNewsletter(SIGNUP), { outcome: "unavailable" });
    assert.equal(requests.length, 0);
    assert.equal(logged(), 1);
  });

  test(`an empty ${name} counts as not set`, async () => {
    process.env[name] = "";
    assert.deepEqual(await addToNewsletter(SIGNUP), { outcome: "unavailable" });
    assert.equal(requests.length, 0);
  });
}

test("a URL without a scheme is unavailable, not a crash", async () => {
  process.env.NEWSLETTER_API_URL = "newsletter.example.com";
  assert.deepEqual(await addToNewsletter(SIGNUP), { outcome: "unavailable" });
  assert.equal(requests.length, 0);
});

test("the endpoint is found from the origin, with or without a trailing slash or path", async () => {
  for (const url of [platform, `${platform}/`, `${platform}/api/v1`]) {
    process.env.NEWSLETTER_API_URL = url;
    await addToNewsletter(SIGNUP);
  }
  assert.deepEqual(
    requests.map((request) => request.url),
    ["/api/v1/contacts", "/api/v1/contacts", "/api/v1/contacts"],
  );
});

test("a platform that refuses the connection is unavailable", async () => {
  const closed = http.createServer();
  await new Promise((resolve) => closed.listen(0, "127.0.0.1", resolve));
  const { port } = closed.address();
  await new Promise((resolve) => closed.close(resolve));
  process.env.NEWSLETTER_API_URL = `http://127.0.0.1:${port}`;
  assert.deepEqual(await addToNewsletter(SIGNUP), { outcome: "unavailable" });
  assert.equal(logged(), 1);
});

test("a platform that never answers gives up at the timeout", async () => {
  reply = () => {};
  const started = performance.now();
  assert.deepEqual(await addToNewsletter(SIGNUP, 200), {
    outcome: "unavailable",
  });
  const took = performance.now() - started;
  assert.ok(took >= 190 && took < 2000, `gave up after ${Math.round(took)}ms`);
  assert.equal(logged(), 1);
});

test("a reply that stalls after its headers gives up at the timeout too", async () => {
  reply = (req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.write('{"status":');
  };
  const started = performance.now();
  assert.deepEqual(await addToNewsletter(SIGNUP, 200), {
    outcome: "unavailable",
  });
  const took = performance.now() - started;
  assert.ok(took >= 190 && took < 2000, `gave up after ${Math.round(took)}ms`);
  // Logged as the timeout it is, not as a reply from some other server.
  assert.match(String(console.error.mock.calls[0].arguments[1]), /Timeout/);
});

test("the timeout is 5 seconds unless a test asks for less", async (t) => {
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  const asked = [];
  t.mock.method(AbortSignal, "timeout", (ms) => {
    asked.push(ms);
    return timeout(ms);
  });
  await addToNewsletter(SIGNUP);
  assert.deepEqual(asked, [5000]);
});

test("the visitor's address is the first x-forwarded-for entry, when it is an IP", () => {
  const ip = (value) =>
    clientIp(
      new Request("http://localhost/", {
        headers: value === undefined ? {} : { "x-forwarded-for": value },
      }),
    );
  assert.equal(ip("203.0.113.7"), "203.0.113.7");
  assert.equal(ip("203.0.113.7, 10.0.0.1"), "203.0.113.7");
  assert.equal(ip(" 2001:db8::1 , 10.0.0.1"), "2001:db8::1");
  assert.equal(ip("::ffff:127.0.0.1"), "::ffff:127.0.0.1");
  assert.equal(ip(undefined), undefined);
  assert.equal(ip(""), undefined);
  assert.equal(ip("unknown"), undefined);
  assert.equal(ip("fe80::1%eth0"), undefined);
  // Longer than the platform's schema allows: sending it would fail the whole signup.
  assert.equal(ip(`${"1:".repeat(23)}1`), undefined);
});

test("the waitlist adds to the newsletter only on the opt-in, with its tag and source", () => {
  const route = source("src/app/api/waitlist/route.ts");
  assert.match(route, /newsletter !== true/);
  assert.match(route, /tags: \["waitlist"\]/);
  assert.match(route, /source: "rightmodeler\.com\/waitlist"/);
  // After Resend took the email: the newsletter never decides whether the waitlist signup worked.
  assert.ok(
    route.indexOf("addToNewsletter(") > route.indexOf("resend.emails.send("),
    "the waitlist must send its email before it calls the newsletter",
  );
});

test("the waitlist's opt-in box starts unchecked", () => {
  const form = source("src/components/sections/waitlist-form.tsx");
  assert.match(form, /type="checkbox"/);
  assert.match(form, /name="newsletter"/);
  assert.doesNotMatch(form, /defaultChecked|\bchecked[=\s]/);
});

test("the footer's form signs up through its own route", () => {
  assert.match(
    source("src/app/api/newsletter/route.ts"),
    /source: "rightmodeler\.com\/footer"/,
  );
  assert.match(
    source("src/components/sections/newsletter-form.tsx"),
    /fetch\("\/api\/newsletter"/,
  );
});

test("the key never reaches browser code", () => {
  const browserFiles = listFiles(path.join(webRoot, "src"), (file) =>
    /\.tsx?$/.test(file),
  ).filter((file) =>
    /^\s*["']use client["']/.test(fs.readFileSync(file, "utf8")),
  );
  assert.ok(browserFiles.length > 0, "no client components found");
  for (const file of browserFiles) {
    const text = fs.readFileSync(file, "utf8");
    assert.doesNotMatch(
      text,
      /NEWSLETTER_(?:API_URL|API_KEY|ID)\b|@\/lib\/newsletter/,
      `${path.relative(webRoot, file)} is browser code but reaches for the newsletter key`,
    );
  }
});
