/**
 * Spec for the dev-server virtual-module file disclosure.
 *
 * These tests fail while vite embeds the request suffix of
 * `__vite-browser-external` and `__vite-optional-peer-dep` into generated
 * JavaScript without escaping. A fix that escapes those suffixes, or that
 * refuses to serve files outside server.fs.allow, makes them pass.
 *
 * Run from the repository root, after installing dependencies:
 *   npm ci
 *   node --test tests/vite-virtual-module-file-read.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function nonLoopbackIPv4() {
  for (const addresses of Object.values(os.networkInterfaces())) {
    for (const address of addresses ?? []) {
      if (address.family === "IPv4" && !address.internal) return address.address;
    }
  }
  return null;
}

function outsideFile(name) {
  const filePath = path.join(os.tmpdir(), name);
  const marker = `outside-file-marker-${name}`;
  fs.writeFileSync(filePath, marker);
  return { filePath, marker };
}

async function withDevServer(fn) {
  const server = await createServer({
    root,
    configFile: path.join(root, "vite.config.ts"),
    server: { port: 0 },
    logLevel: "silent",
  });
  await server.listen();
  try {
    assert.equal(
      server.config.server.host,
      "::",
      "vite.config.ts must be the server under test",
    );
    const listening = server.httpServer.address();
    assert.equal(listening.address, "::");
    await fn(server, listening.port);
  } finally {
    await server.close();
  }
}

async function readRaw(port, host, filePath) {
  const response = await fetch(`http://${host}:${port}/@fs${filePath}?raw`);
  return { status: response.status, body: await response.text() };
}

test("browser-external virtual module does not disclose files outside the project", async () => {
  const host = nonLoopbackIPv4();
  assert.ok(host, "a non-loopback IPv4 address is required to reach the dev server");
  const { filePath, marker } = outsideFile("vite_browser_external_secret");
  assert.equal(filePath.startsWith(root), false);
  const payload = '`); import("/@fs' + filePath + '"); throw new Error(`';
  const requestPath = "/@id/" + encodeURI(`__vite-browser-external:${payload}`);
  try {
    await withDevServer(async (server, port) => {
      const before = await readRaw(port, host, filePath);
      assert.equal(before.body.includes(marker), false);

      const attack = await fetch(`http://${host}:${port}${requestPath}`);
      await attack.text();

      const after = await readRaw(port, host, filePath);
      assert.equal(
        server.moduleGraph.safeModulesPath.has(filePath),
        false,
        "the virtual module request added an outside file to the fs allow list",
      );
      assert.equal(
        after.body.includes(marker),
        false,
        `dev server disclosed ${filePath} after a __vite-browser-external request (status ${attack.status}, read status ${after.status})`,
      );
    });
  } finally {
    fs.rmSync(filePath, { force: true });
  }
});

test("optional-peer-dep virtual module does not disclose files outside the project", async () => {
  const host = nonLoopbackIPv4();
  assert.ok(host, "a non-loopback IPv4 address is required to reach the dev server");
  const { filePath, marker } = outsideFile("vite_optional_peer_secret");
  assert.equal(filePath.startsWith(root), false);
  const peer = '`);\nimport "/@fs' + filePath + '";\nthrow new Error(`';
  const requestPath = "/@id/" + encodeURI(`__vite-optional-peer-dep:${peer}:.js`);
  try {
    await withDevServer(async (server, port) => {
      const before = await readRaw(port, host, filePath);
      assert.equal(before.body.includes(marker), false);

      const attack = await fetch(`http://${host}:${port}${requestPath}`);
      await attack.text();

      const after = await readRaw(port, host, filePath);
      assert.equal(
        server.moduleGraph.safeModulesPath.has(filePath),
        false,
        "the virtual module request added an outside file to the fs allow list",
      );
      assert.equal(
        after.body.includes(marker),
        false,
        `dev server disclosed ${filePath} after a __vite-optional-peer-dep request (status ${attack.status}, read status ${after.status})`,
      );
    });
  } finally {
    fs.rmSync(filePath, { force: true });
  }
});
