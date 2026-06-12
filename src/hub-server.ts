import { createHubServer, HUB_DEFAULT_PATH } from "./hub.js";

const host = process.env.HUB_HOST ?? "0.0.0.0";
const port = parsePort(process.env.HUB_PORT ?? process.env.PORT, 8789);
const path = process.env.HUB_PATH ?? HUB_DEFAULT_PATH;

const server = createHubServer({ path });

server.listen(port, host, () => {
  console.log(`evenapp hub listening on ${host}:${port}${path}`);
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    server.close(() => process.exit(0));
  });
}

function parsePort(value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  const port = Number(value);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error("HUB_PORT must be an integer from 1 to 65535");
  }
  return port;
}
