import { createServer } from "http";

import app from "./app.js";

const port = Number(process.env.PORT) || 3000;

createServer((req, res) => {
  void Promise.resolve(app(req, res)).catch((error: unknown) => {
    res.statusCode = 500;
    res.end(error instanceof Error ? error.message : "Internal Server Error");
  });
}).listen(port, () => {
  // biome-ignore lint/suspicious/noConsole: The local server prints its listening address.
  console.log(`Listening on http://localhost:${port}`);
});
