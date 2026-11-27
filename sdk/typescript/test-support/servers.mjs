// Stand-ins for nomi in the states it can be in, for tests of what the agent sees
// when nomi is not healthy.
import { createServer as createHttpServer } from "node:http";
import { createServer } from "node:net";

/** Accepts connections and never answers. */
export class Silent {
  static async start() {
    const silent = new Silent();
    await new Promise((done) => silent.server.listen(0, "127.0.0.1", done));
    silent.port = silent.server.address().port;
    silent.endpoint = `http://127.0.0.1:${silent.port}`;
    return silent;
  }

  constructor() {
    this.held = new Set();
    this.server = createServer((socket) => {
      this.held.add(socket);
      socket.on("error", () => undefined);
      socket.on("close", () => this.held.delete(socket));
      socket.resume();
    });
  }

  async stop() {
    for (const socket of this.held) socket.destroy();
    await new Promise((done) => this.server.close(done));
  }
}

/**
 * Answers every POST with one HTTP status and an empty body (200: a collector that
 * accepts everything; 500: a nomi that fails; 401: one that refuses the token).
 * `requests` counts what it received.
 */
export class Answering {
  static async start(status, headers = {}) {
    const answering = new Answering(status, headers);
    await new Promise((done) => answering.server.listen(0, "127.0.0.1", done));
    answering.port = answering.server.address().port;
    answering.endpoint = `http://127.0.0.1:${answering.port}`;
    return answering;
  }

  constructor(status, headers) {
    this.requests = [];
    this.sockets = new Set();
    this.server = createHttpServer((request, response) => {
      const chunks = [];
      request.on("data", (chunk) => chunks.push(chunk));
      request.on("end", () => {
        this.requests.push({ path: request.url, headers: { ...request.headers }, body: Buffer.concat(chunks) });
        response.writeHead(status, { "content-length": "0", ...headers });
        response.end();
      });
    });
    this.server.on("connection", (socket) => {
      this.sockets.add(socket);
      socket.on("close", () => this.sockets.delete(socket));
    });
  }

  async stop() {
    for (const socket of this.sockets) socket.destroy();
    await new Promise((done) => this.server.close(done));
  }
}

/** A loopback port with nothing listening on it (connections are refused). */
export { freePort as closedPort } from "./receiver.mjs";
