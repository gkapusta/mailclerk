// Run after npm run build. This server has no Electron bridge or access to mail.
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
const root = new URL("../../out/renderer/", import.meta.url);
const fixture = await readFile(new URL("fixture.js", import.meta.url));
const types = {
  js: "text/javascript",
  css: "text/css",
  html: "text/html",
  svg: "image/svg+xml",
  woff2: "font/woff2",
  png: "image/png",
};
const server = createServer(async (req, res) => {
  const path = req.url.split("?")[0];
  if (path !== "/" && !/^\/assets\/[a-zA-Z0-9._-]+$/.test(path) && path !== "/fixture.js")
    return res.writeHead(404).end();
  try {
    const name = path === "/" ? "index.html" : path.slice(1);
    let body = name === "fixture.js" ? fixture : await readFile(new URL(name, root));
    if (path === "/")
      body = body.toString().replace("<head>", '<head><script src="/fixture.js"></script>');
    res
      .writeHead(200, {
        "Content-Type": types[name.split(".").pop()] ?? "application/octet-stream",
        "Cache-Control": "no-store",
        "Content-Security-Policy":
          "default-src 'self'; connect-src 'none'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; frame-src 'self' blob:",
      })
      .end(body);
  } catch {
    res.writeHead(404).end();
  }
});
server.listen(4179, "127.0.0.1", () => console.log("Demo inbox at http://127.0.0.1:4179/"));
