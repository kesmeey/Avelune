import assert from "node:assert/strict";
import test from "node:test";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { createPublicWebReader, isPublicAddress, publicWebUrl } from "../src/public-web.ts";

function fixture(routes, lookup = async () => [{ address: "8.8.8.8", family: 4 }]) {
  const requests = [], responses = [];
  const reader = createPublicWebReader({ lookup, request(url, options, receive) {
    requests.push({ url: url.href, options });
    const request = new EventEmitter();
    request.destroy = () => { request.destroyed = true; return request; };
    request.end = () => queueMicrotask(() => {
      const route = routes[url.href] ?? { body: "fixture" };
      const response = new PassThrough();
      responses.push(response);
      response.statusCode = route.status ?? 200;
      response.headers = { "content-type": "text/plain", ...route.headers };
      response.complete = false;
      receive(response);
      if (route.stall || response.destroyed) return;
      if (route.chunks) { for (const chunk of route.chunks) { if (response.destroyed) break; response.write(chunk); } }
      else response.write(route.body ?? "");
      response.complete = true; response.end();
    });
    return request;
  } });
  return { reader, requests, responses };
}

test("address policy handles IPv4 encodings, IPv6 mapped addresses, special ranges and public IPs", () => {
  for (const ip of ["0.0.0.0", "127.0.0.1", "10.0.0.1", "100.64.0.1", "169.254.169.254", "172.16.0.1", "192.168.0.1", "198.18.0.1", "198.51.100.1", "224.0.0.1", "255.255.255.255", "::", "::1", "fc00::1", "fe80::1", "fec0::1", "ff02::1", "::ffff:127.0.0.1", "::ffff:7f00:1", "2001:db8::1", "2002:7f00:1::", "64:ff9b::7f00:1"]) assert.equal(isPublicAddress(ip), false, ip);
  for (const ip of ["8.8.8.8", "1.1.1.1", "2606:4700:4700::1111", "2001:4860:4860::8888", "::ffff:808:808"]) assert.equal(isPublicAddress(ip), true, ip);
  for (const url of ["http://2130706433/", "http://0x7f000001/", "http://0177.0.0.1/", "http://[::ffff:7f00:1]/", "http://name.local/", "http://child.localhost/", "http://localhost./", "http://ipify.org/", "https://api.ipify.org/", "http://user:PRIVATE_PASSWORD@example.com/", "file:///local", "http://example.com:8080/"]) {
    assert.throws(() => publicWebUrl(url), (error) => { assert(!error.message.includes("PRIVATE_PASSWORD")); return true; });
  }
});

test("every redirect gets URL and DNS checks before the next request", async () => {
  for (const location of ["http://127.0.0.1/secret", "http://[::ffff:7f00:1]/", "http://ipify.org/", "http://user:PRIVATE_PASSWORD@example.com/"]) {
    const { reader, requests } = fixture({ "https://public.test/": { status: 302, headers: { location } } });
    await assert.rejects(reader("https://public.test/")); assert.equal(requests.length, 1);
  }
  const { reader, requests } = fixture({ "https://public.test/": { status: 302, headers: { location: "https://mixed.test/" } } }, async (host) => host === "mixed.test" ? [{ address: "8.8.8.8", family: 4 }, { address: "127.0.0.1", family: 4 }] : [{ address: "8.8.8.8", family: 4 }]);
  await assert.rejects(reader("https://public.test/"), (error) => error.details.code === "DNS_BLOCKED"); assert.equal(requests.length, 1);
});

test("connection lookup stays pinned to validated addresses and keeps the original HTTPS host", async () => {
  let lookups = 0;
  const { reader, requests } = fixture({}, async () => [{ address: ++lookups === 1 ? "8.8.8.8" : "127.0.0.1", family: 4 }]);
  const page = await reader("https://public.test/path");
  const sent = requests[0];
  assert.equal(sent.url, "https://public.test/path"); assert.equal(page.body, "fixture");
  const pinned = await new Promise((resolve, reject) => sent.options.lookup("public.test", { all: true }, (error, value) => error ? reject(error) : resolve(value)));
  assert.deepEqual(pinned, [{ address: "8.8.8.8", family: 4 }]); assert.equal(lookups, 1);
});

test("relative redirects return the final source, while loops and excess redirects fail", async () => {
  const { reader } = fixture({ "https://public.test/": { status: 301, headers: { location: "/article" } }, "https://public.test/article": { body: "正文" } });
  const page = await reader("https://public.test/"); assert.equal(page.url, "https://public.test/article"); assert.equal(page.body, "正文");
  const loop = fixture({ "https://public.test/": { status: 302, headers: { location: "/#different-fragment" } } });
  await assert.rejects(loop.reader("https://public.test/"), (error) => error.details.code === "REDIRECT_LOOP");
  const capped = fixture({ "https://public.test/": { status: 302, headers: { location: "/another" } } });
  await assert.rejects(capped.reader("https://public.test/", { maxRedirects: 0 }), (error) => error.details.code === "TOO_MANY_REDIRECTS");
});

test("declared and chunked body limits stop reading; unsupported content is rejected", async () => {
  for (const route of [{ headers: { "content-length": "1000" } }, { chunks: [Buffer.alloc(32), Buffer.alloc(32), Buffer.alloc(32)] }]) {
    const { reader, responses } = fixture({ "https://public.test/": route });
    await assert.rejects(reader("https://public.test/", { maxBytes: 64 }), (error) => error.details.code === "PAGE_TOO_LARGE");
    assert(responses[0].destroyed);
  }
  for (const headers of [{ "content-type": "application/octet-stream" }, { "content-encoding": "gzip" }]) {
    const { reader } = fixture({ "https://public.test/": { headers } }); await assert.rejects(reader("https://public.test/"));
  }
});

test("the total deadline covers DNS and a body stalled after headers", async () => {
  const dnsStall = fixture({}, () => new Promise(() => {}));
  await assert.rejects(dnsStall.reader("https://public.test/", { timeoutMs: 30 }), (error) => error.details.category === "timeout"); assert.equal(dnsStall.requests.length, 0);
  const bodyStall = fixture({ "https://public.test/": { stall: true } });
  await assert.rejects(bodyStall.reader("https://public.test/", { timeoutMs: 30 }), (error) => error.details.category === "timeout"); assert(bodyStall.responses[0].destroyed);
});

test("cancellation during reading destroys the owned response; pre-cancelled work never dispatches", async () => {
  const cancel = new AbortController();
  const { reader, requests, responses } = fixture({ "https://public.test/": { stall: true } });
  setTimeout(() => cancel.abort(), 15);
  await assert.rejects(reader("https://public.test/", { signal: cancel.signal }), (error) => error.details.category === "cancelled");
  assert(responses[0].destroyed);
  await assert.rejects(reader("https://public.test/", { signal: cancel.signal })); assert.equal(requests.length, 1);
});
