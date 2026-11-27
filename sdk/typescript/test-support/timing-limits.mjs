// Limits for the added-time check (test/never-affects.test.mjs with NOMI_TIMING=1,
// `npm run test:timing`). An adapter's route adds its own entry to LIMITS, measured
// the same way: `node scripts/measure-added-time.mjs` prints what is needed.
//
// Added time is the median, over ROUNDS rounds, of each state's run minus the same
// round's baseline, in total (`elapsed`) and after the app's last output (`exitTime`,
// the agent's exit). Each limit is the highest median measured plus 0.15 s, rounded
// up to the next 0.05 s, as the Python suite sets its own (test_never_affects_agent.py).
//
// Manual route, measured 2026-11-23 on this machine (Intel macOS, 12 logical CPUs,
// Node 22.13.0), alone: no other test suite or session's work was running. The
// one-minute load average during the batches was 4.8 to 5.9 (the machine's resting
// level that day: iCloud's sync daemons, fileproviderd and bird, were using one to
// two cores throughout). `node scripts/measure-added-time.mjs 4`: 20 rounds as four
// batches of five. Single runs moved by up to 0.36 s, medians of 5 by at most 0.065 s.
//
//   state          metric    medians of 5 (s)                single runs (s)     limit
//   up             elapsed   0.273  0.254  0.295  0.250      0.180 to 0.377      0.45
//   up             exitTime  0.001  0.002  0.001  0.001      -0.001 to 0.009     0.2
//   hang           elapsed   0.377  0.335  0.380  0.331      0.314 to 0.675      0.55
//   hang           exitTime  0.001  0.002  0.002  0.001      0.000 to 0.003      0.2
//   afterTimeout   elapsed   0.055  0.120  0.059  0.079      0.043 to 0.166      0.3
//   afterTimeout   exitTime  0.000  0.000  0.000  0.000      -0.001 to 0.003     0.2
//
// An earlier measurement the same day, with other sessions working (load average 4.0
// to 5.2), gave medians of at most 0.294 (up), 0.348 (hang) and 0.099 (afterTimeout).
//
// Where the time goes: about 0.09 s at startup with nomi on (reading the commit, the
// dirty state and the root commit with git, as the Python SDK does); with nomi up,
// close then delivers what is queued (each request is a synced write in the
// receiver); with a receiver that accepts and never answers, close waits for the
// attempt in flight about CLOSE_ANSWER_WAIT (0.25 s) and no longer.
//
// "afterTimeout" is the case the bounded close is for: the agent works LINGER
// seconds, past the client's 1 s request timeout, with a receiver that never
// answers, so the first attempt has timed out before close. Close then adds no
// attempt of its own.
//
// The check fails when that is reverted (run 2026-11-23, alone, `npm run test:timing`
// with the change made locally and not kept):
//   - the "last attempt timed out, so no further attempt" rule taken out of flush():
//     afterTimeout +0.340 s (runs 0.33 to 0.36) against the limit of 0.3; up and hang
//     unchanged (0.254, 0.333);
//   - close's bounded wait for the attempt in flight taken out as well: hang +1.055 s
//     (runs 1.04 to 1.06) against 0.55, afterTimeout +0.604 s (0.59 to 0.63) against 0.3.
// The afterTimeout limit lies 0.04 s below the reverted figure and 0.18 s above the
// highest median measured with the rule in place.
//
// The other states (down, 500, a refused token, unable to queue) are not timed
// here; their answer, exit code, requests and stderr are compared in the default
// suite.
export const ROUNDS = 5;
export const LINGER = 1.5; // seconds, beyond the client's 1 s request timeout
export const LIMITS = {
  manual: {
    up: { elapsed: 0.45, exitTime: 0.2 },
    hang: { elapsed: 0.55, exitTime: 0.2 },
    afterTimeout: { elapsed: 0.3, exitTime: 0.2 },
  },
  // Durable delivery: held to the manual route's own limits (the spool must add no
  // time beyond them); a black hole and a reset are held to the hang limits, nomi
  // down to the up limits. Measured below.
  "manual-durable": {
    up: { elapsed: 0.45, exitTime: 0.2 },
    hang: { elapsed: 0.55, exitTime: 0.2 },
    afterTimeout: { elapsed: 0.3, exitTime: 0.2 },
    down: { elapsed: 0.45, exitTime: 0.2 },
    reset: { elapsed: 0.55, exitTime: 0.2 },
    blackhole: { elapsed: 0.55, exitTime: 0.2 },
  },
};
