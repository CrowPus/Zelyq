import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import net from "node:net";
import { test } from "node:test";
import { servicesReadyScript } from "../src/services/pipelines/engine.js";

/** A port that drops its first connections, as Docker's does while the service starts. */
async function service(drops: number, greeting?: string) {
  let seen = 0;
  const open = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    seen += 1;
    socket.on("error", () => undefined);
    if (seen <= drops) {
      socket.resetAndDestroy();
      return;
    }
    open.add(socket);
    if (greeting) socket.write(greeting);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    host: "127.0.0.1",
    port: (server.address() as net.AddressInfo).port,
    seen: () => seen,
    close: () => {
      for (const socket of open) socket.destroy();
      server.close();
    },
  };
}

function wait(hosts: { host: string; port: number }[]): Promise<number> {
  return new Promise((resolve) => {
    const child = execFile("sh", [], { timeout: 45_000 }, (error) =>
      resolve(error ? Number(error.code ?? -1) : 0),
    );
    child.stdin?.end(servicesReadyScript(hosts));
  });
}

test("a service is ready only once it keeps a connection, not when its port merely opens", async () => {
  const quiet = await service(3);
  const talks = await service(2, "hello");
  try {
    assert.equal(await wait([quiet, talks]), 0);
    assert.equal(quiet.seen(), 4, "the three dropped connections did not count as ready");
    assert.equal(talks.seen(), 3, "nor did these two");
  } finally {
    quiet.close();
    talks.close();
  }
});
