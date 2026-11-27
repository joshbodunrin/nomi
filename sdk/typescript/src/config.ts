/**
 * Explicit managed-home configuration; never discovers sessions or prints secrets.
 * The port of the Python SDK's `config.py`, with the same file checks: a regular
 * file, not a symbolic link, owned by this user, readable by nobody else, at most
 * 1 MiB.
 */
import * as fs from "node:fs";
import * as path from "node:path";

export function privateText(file: string): string {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const info = fs.fstatSync(fd);
    const uid = typeof process.getuid === "function" ? process.getuid() : info.uid;
    if (!info.isFile() || info.uid !== uid || (info.mode & 0o077) !== 0 || info.size > 1024 * 1024) {
      throw new Error("private user-owned configuration required");
    }
    return fs.readFileSync(fd, "utf8");
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * The http address an agent on this machine sends to for a home's receiver, or
 * null when the home's listen is not one nomi writes. 127.0.0.1:port as always. A
 * wildcard listen (0.0.0.0:port, set only with listen_beyond_loopback) also
 * answers on 127.0.0.1, so that is the address. Any other address is refused:
 * plain http to it would need the SDK's insecure setting, and reading a home never
 * turns that on. Python's `home_endpoint` does the same.
 */
export function homeEndpoint(sdk: Record<string, unknown>): string | null {
  const listen = sdk.listen;
  if (typeof listen !== "string") return null;
  const match = /^([0-9]{1,3}(?:\.[0-9]{1,3}){3}):([0-9]{1,5})$/.exec(listen);
  if (!match || !(Number(match[2]) >= 1 && Number(match[2]) <= 65535)) return null;
  const [, host, port] = match;
  if (host === "127.0.0.1") return "http://" + listen;
  if (sdk.listen_beyond_loopback !== true) return null;
  if (host === "0.0.0.0") return "http://127.0.0.1:" + port;
  throw new Error(
    `this home's receiver listens on ${listen}, not on 127.0.0.1, so reading the home ` +
      "will not choose an address for you: pass the endpoint explicitly (https " +
      "through your own encrypting proxy, or plain http only with the SDK's " +
      "insecure setting turned on by name)",
  );
}

/** Read only the explicitly chosen home. Source binding is never inferred. */
export function managedConfiguration(home: string): { endpoint: string; source: string; token: string } {
  if (!path.isAbsolute(home)) throw new Error("absolute managed home required");
  const config = JSON.parse(privateText(path.join(home, "config.json")));
  const sdk = (config && typeof config === "object" && config.sdk && typeof config.sdk === "object" && config.sdk) || {};
  const source = typeof sdk.source === "string" ? sdk.source : "";
  if (config.version !== 2 || !["sdk", "both"].includes(config.mode) || !/^[A-Za-z0-9_.:-]{1,128}$/.test(source)) {
    throw new Error("enabled version-2 SDK configuration required");
  }
  const endpoint = homeEndpoint(sdk);
  if (endpoint === null) throw new Error("enabled version-2 SDK configuration required");
  return { endpoint, source, token: privateText(path.join(home, "write-token")).trim() };
}
