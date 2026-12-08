import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import https from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { nodeRequest as request, type ClientCertSettings, type HttpRequest } from "../src/node-request";

const nodeRequest = (settings: ClientCertSettings, req: HttpRequest) => request(settings, req, { https, readFile, homedir });

// A CA, a server certificate for localhost and a client certificate, made with
// openssl in a temporary directory.
const dir = mkdtempSync(join(tmpdir(), "pg-sync-tls-"));
const file = (name: string) => join(dir, name);
const openssl = (args: string[]) => execFileSync("openssl", args, { cwd: dir, stdio: "pipe" });

before(() => {
  openssl(["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-days", "1",
    "-subj", "/CN=test CA", "-keyout", "ca.key", "-out", "ca.pem"]);
  for (const [name, cn, ext] of [["server", "localhost", "subjectAltName=DNS:localhost"], ["client", "test-device", "extendedKeyUsage=clientAuth"]]) {
    openssl(["req", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-subj", `/CN=${cn}`,
      "-keyout", `${name}.key`, "-out", `${name}.csr`]);
    writeFileSync(file(`${name}.ext`), ext);
    openssl(["x509", "-req", "-in", `${name}.csr`, "-CA", "ca.pem", "-CAkey", "ca.key", "-CAcreateserial",
      "-days", "1", "-extfile", `${name}.ext`, "-out", `${name}.pem`]);
  }
  https.globalAgent.options.ca = readFileSync(file("ca.pem"));
});

after(() => {
  delete https.globalAgent.options.ca;
  rmSync(dir, { recursive: true, force: true });
});

/** Server that asks for a client certificate and replies with the peer CN it got. */
async function withServer(requireCert: boolean, run: (url: string) => Promise<void>): Promise<void> {
  const server = https.createServer(
    {
      key: readFileSync(file("server.key")),
      cert: readFileSync(file("server.pem")),
      ca: readFileSync(file("ca.pem")),
      requestCert: true,
      rejectUnauthorized: requireCert,
    },
    (req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        const peer = (req.socket as import("node:tls").TLSSocket).getPeerCertificate();
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ cn: peer?.subject?.CN ?? null, method: req.method, apiKey: req.headers["x-api-key"], body }));
      });
    },
  );
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    await run(`https://localhost:${(server.address() as AddressInfo).port}`);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

const noCert = { clientCertPath: "", clientKeyPath: "" };
const withCert = () => ({ clientCertPath: file("client.pem"), clientKeyPath: file("client.key") });

test("succeeds without a certificate when the server only asks for one", async () => {
  await withServer(false, async (url) => {
    const res = await nodeRequest(noCert, { url: `${url}/notes`, method: "GET", headers: { "X-Api-Key": "k" } });
    assert.equal(res.status, 200);
    assert.deepEqual(res.json, { cn: null, method: "GET", apiKey: "k", body: "" });
  });
});

test("presents the configured client certificate", async () => {
  await withServer(true, async (url) => {
    const body = JSON.stringify({ path: "a.md" });
    const res = await nodeRequest(withCert(), { url: `${url}/notes`, method: "POST", body, contentType: "application/json" });
    assert.equal(res.status, 200);
    assert.deepEqual(res.json, { cn: "test-device", method: "POST", body });
  });
});

test("fails when the server requires a certificate and none is configured", async () => {
  await withServer(true, async (url) => {
    await assert.rejects(nodeRequest(noCert, { url: `${url}/notes`, method: "GET" }));
  });
});

test("returns non-JSON error bodies as text", async () => {
  const server = https.createServer({ key: readFileSync(file("server.key")), cert: readFileSync(file("server.pem")) }, (_req, res) => {
    res.statusCode = 421;
    res.end("Misdirected Request");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const res = await nodeRequest(noCert, { url: `https://localhost:${(server.address() as AddressInfo).port}/`, method: "GET" });
    assert.equal(res.status, 421);
    assert.equal(res.text, "Misdirected Request");
    assert.equal(res.json, undefined);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});
