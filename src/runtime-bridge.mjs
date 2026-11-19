import http from "node:http";
const host = process.env.PA_GATEWAY_HOST ?? "host.docker.internal",
  port = Number(process.env.PA_GATEWAY_PORT),
  secret = process.env.PA_BRIDGE_SECRET;
const allowed =
  /^\/(?:model\/[\w-]+\/|api\/(?:tools\/|delegations(?:\/|$)|status$))/;
const server = http.createServer((req, res) => {
  if (!allowed.test((req.url ?? "").split("?")[0])) {
    res.writeHead(403);
    res.end("Capability route denied");
    return;
  }
  const headers = {
    ...req.headers,
    host: host + ":" + port,
    "x-runtime-bridge": secret,
  };
  delete headers.cookie;
  delete headers.origin;
  const upstream = http.request(
    { hostname: host, port, path: req.url, method: req.method, headers },
    (response) => {
      res.writeHead(response.statusCode ?? 502, response.headers);
      response.pipe(res);
    },
  );
  upstream.on("error", () => {
    if (!res.headersSent) res.writeHead(502);
    res.end("Capability gateway unavailable");
  });
  res.on("close", () => upstream.destroy());
  req.pipe(upstream);
});
server.listen(3210, "0.0.0.0");
