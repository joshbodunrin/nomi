// A test CA and server certificates made in a test's temporary folder, and a fake
// nomi receiver over TLS on 127.0.0.1. Nothing is installed or trusted outside the
// test: a client trusts the CA only through NODE_EXTRA_CA_CERTS set for its process.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:https";
import { createServer as plainServer } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";

import { pythonEnv, pythonProgram } from "./python.mjs";
import { CHECKOUT } from "./receiver.mjs";

const LEAVES = { ip: "IP:127.0.0.1", localhost: "DNS:localhost", other: "DNS:other.test" };

/** ca.pem and NAME.pem / NAME.key per leaf: Python's `cryptography` if this Python has it, else openssl. */
export function certificates(folder) {
  const python = pythonProgram();
  if (python && spawnSync(python, ["-c", "import cryptography"]).status === 0) {
    const made = spawnSync(python, [join(CHECKOUT, "sdk/python/tests/tls_fixture.py"), folder], { env: pythonEnv(), encoding: "utf8" });
    if (made.status === 0) return "python cryptography";
  }
  const openssl = [join(homedir(), "opt/anaconda3/bin/openssl"), "openssl"].find((p) => p === "openssl" || existsSync(p));
  const ssl = (...args) => {
    const r = spawnSync(openssl, args, { cwd: folder, encoding: "utf8" });
    if (r.status !== 0) throw new Error(`openssl ${args.join(" ")}: ${r.stderr}`);
  };
  ssl("req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-keyout", "ca.key", "-out", "ca.pem", "-days", "1", "-subj", "/CN=nomi test CA");
  for (const [name, alt] of Object.entries(LEAVES)) {
    writeFileSync(join(folder, name + ".ext"), `subjectAltName=${alt}\nbasicConstraints=critical,CA:FALSE\nextendedKeyUsage=serverAuth\n`);
    ssl("req", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-keyout", name + ".key", "-out", name + ".csr", "-subj", `/CN=nomi test ${name}`);
    ssl("x509", "-req", "-in", name + ".csr", "-CA", "ca.pem", "-CAkey", "ca.key", "-CAcreateserial", "-out", name + ".pem", "-days", "1", "-extfile", name + ".ext");
  }
  return "openssl";
}

/** A free port in 5100-5199, the range these tests may use. */
export async function freePort() {
  for (let port = 5100; port < 5200; port++) {
    const free = await new Promise((done) => {
      const probe = plainServer();
      probe.once("error", () => done(false));
      probe.listen(port, "127.0.0.1", () => probe.close(() => done(true)));
    });
    if (free) return port;
  }
  throw new Error("no free port in 5100-5199");
}

/** A fake nomi receiver over TLS: accepts everything, keeps path, Host and Authorization. */
export async function receiver(folder, leaf) {
  const requests = [];
  const failedHandshakes = [];
  const server = createServer({ key: readFileSync(join(folder, leaf + ".key")), cert: readFileSync(join(folder, leaf + ".pem")) }, (request, response) => {
    request.resume();
    request.on("end", () => {
      requests.push({ path: request.url, host: request.headers.host, authorization: request.headers.authorization });
      const body = request.url === "/v1/traces" ? "" : '{"version":1,"durable":true}';
      response.writeHead(200, { "content-length": Buffer.byteLength(body) });
      response.end(body);
    });
  });
  server.on("tlsClientError", (error) => failedHandshakes.push(error.code ?? error.message));
  const port = await freePort();
  await new Promise((done) => server.listen(port, "127.0.0.1", done));
  return { port, requests, failedHandshakes, stop: () => new Promise((done) => { server.closeAllConnections?.(); server.close(done); }) };
}

