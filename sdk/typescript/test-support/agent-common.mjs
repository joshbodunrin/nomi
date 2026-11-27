// What every never-affects agent does besides its own route (see never-affects.mjs).
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

/** Break nomi itself when the test asks for it (APP_FAULT). Call before fromEnv. */
export function agentSetup() {
  if (process.env.APP_FAULT === "enqueue") {
    // The client cannot queue anything: a fault inside nomi, not an outage.
    const { Client } = require("runnomi-sdk");
    Client.prototype._enqueue = () => {
      throw new Error("nomi bug");
    };
  }
  if (process.env.APP_FAULT === "diskfull" && process.env.APP_NOMI_SPOOL_DIR) {
    // The spool's disk is full: every write into the spool fails as ENOSPC does.
    // Only the spool's paths: the app's own file access is untouched.
    const fs = require("node:fs");
    const spool = process.env.APP_NOMI_SPOOL_DIR;
    const open = fs.promises.open;
    fs.promises.open = function (file, ...rest) {
      if (String(file).startsWith(spool)) return Promise.reject(Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" }));
      return open.call(this, file, ...rest);
    };
  }
}

/** Work that outlasts nomi's request timeout, after the turn and before close. */
export function agentLinger() {
  const seconds = Number(process.env.APP_LINGER || 0);
  return new Promise((done) => setTimeout(done, seconds * 1000));
}
