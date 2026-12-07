const http = require("http");
http.createServer((req, res) => {
  console.log("request", req.method, req.url);
  res.setHeader("Content-Type", "application/json");
  res.end(JSON.stringify({ ok: true, path: req.url, secretSet: Boolean(process.env.API_SECRET), env: process.env.STORLYTIC_ENV ?? null }));
}).listen(Number(process.env.PORT), process.env.HOSTNAME, () => console.log("listening on", process.env.PORT));
