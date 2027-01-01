# Progress: large-push fault fuzzing

## Done
- Worktree `large-push-cuts` from `origin/main` (3690519), deps installed, build/tests run.
- Throwaway fuzzer lives on branch `large-push-cuts-script` (never merged):
  `scripts/large-push-fuzz.mjs` (many seeded rounds, local stand-in service, faults)
  and `scripts/large-push-debug.mjs` (replays one round with full trace).
- Ran 4 processes x 150 rounds (seeds 1..4) and 1 x 200 (seed 11): 0 failures after
  fixing the stand-in. Earlier failures were all stand-in bugs, not code bugs:
  - 503/503 with a body that was not valid JSON for `/source/pieces` (the stand-in
    returned a non-JSON body where the service returns `{pieces:[...]}`; `Api` parsed
    it to `undefined` and `answers.map` threw a TypeError). Fixed the stand-in to use a
    JSON error and proper 503 shape; ruled out as code bug because `api.refusal` falls
    back to `ApiError` only when JSON parse succeeds.
  - "slow" stand-in response answered `{state:'succeeded'}` on a `/source/pieces`
    request, so `answers.map` threw; fixed stand-in to answer the normal route.
  - `silence` on `/source/pieces` with `now: true`: request has no timeout in `ask`
    for step A (`now:true` passes signal only; default `sendOnce` timeoutMs 30s), so a
    truly silent service hangs step A longer than PATIENCE.lostMs. This is a REAL code
    finding to verify (see below).
- Memory: RSS climbs to ~1.5 GB by round 100-150 then stays flat (heap ~15-20 MB);
  could be Node allocator for large Buffers in fuzzer, not a growing leak yet; check.

## Next
- Decide whether silent `/source/pieces` (no answer, no close) is a real hang bug:
  `ask` on step A passes `now: true` and no `timeoutMs`, so `send` uses default 30_000
  ms; `PATIENCE.lostMs` (60s default, 250ms in fuzz) is never applied because the
  `send` promise never settles/times out until 30s. Need a test with short put/lost
  settings: step A should time out at `lostMs` (or a bounded timeout), not 30s.
- Also check: `Limiter.run` when aborted while waiting (waiter never removed on abort).
- Shrink any real failure to smallest seed and add test to `test/core/large-push.test.ts`.

## Ruled out (with why)
- Stand-in `piecesExpired` returning 503 with HTML/text body -> not code bug.
- Stand-in `slow` answering succeeded for `/source/pieces` -> not code bug.
- Stand-in `silence` never answering with no client timeout -> real candidate, see above.

## How to check
- Script branch: `node scripts/large-push-fuzz.mjs --seed 1 --rounds 50`
- Tests: `pnpm exec vitest run test/core/large-push.test.ts test/core/box-large.test.ts test/core/push.test.ts`

## Measurements so far
- 800 rounds across 5 seeds: 0 failures (after stand-in fixes).
- Outcomes (seed 11, 200 rounds): applied 179, refused 9, error 8 ApiError + 4 abort.
- Abort end <= 4 ms after abort; no requests after abort.

## Session 2 (new helper, same branches)
- Worktrees: `wt-lp-cuts` (large-push-cuts) and `wt-lp-script` (large-push-cuts-script), deps installed, build ok, baseline large-push tests 24 passed.
- Task 1 measured (silent /source/pieces, connection open, default PATIENCE): 3 requests at
  13 ms, 30.5 s, 61.5 s; ends at 91.5 s with TargetError UNCONFIRMED ("The box did not confirm
  that it took the files, so the command did not run. Run it again: ocbox then finds out what
  arrived."). Bounded, retried, useful error -> no bug. With lostMs=250 ms (fuzz): 2 requests
  at 14 ms and 30.0 s, ends at 60.0 s with the same error (each attempt still waits the 30 s
  client default, so lostMs is not the per-request bound). No 90 s test added.
- Task 2: Limiter.run took no abort: a waiter aborted while queued was still granted its turn
  and started its task. Test in test/core/large-push.test.ts ('the upload limiter') failed
  first, then fixed: Limiter.run takes a signal, removes the waiter on abort and rejects with
  the signal reason; put passes `active`. 25 tests pass.
- Task 3 memory (node --expose-gc, 100 files x 3 MiB = 314.6 MB, 5 pushes in one process):
  holding the 314.7 MB project buffers: rss 375 -> 829 -> 836 -> 844 -> 850 -> 850 MB,
  heapUsed 7.7 -> 7.9 MB, arrayBuffers 314.7 -> 629.4 -> 629.4 ... (flat after push 1).
  Service discarding upload bytes: rss 375 -> 581 -> 602 -> 621 -> 663 -> 664 MB,
  heapUsed 7.7 -> 7.9 MB, arrayBuffers 314.7 -> 314.8 ... -> 373.6 MB.
  So sendLarge does not keep past pushes' buffers (arrayBuffers 1x project + one extra group
  of ~314 MB held inside sendLarge's upload window); heap flat; RSS is Buffer/allocator
  high-water, not a heap leak. The fuzzer's ~1.5 GB is its own per-round files/expected
  buffers plus allocator retention.

## Task 4 fuzz results
- New cases added to scripts/large-push-fuzz.mjs (script branch) and run with the Limiter fix:
  2040 rounds over 6 parallel processes (seeds 9103, 9105, 9201..9204, 340 each): 0 failures.
  Outcomes: applied 1446, refused 69, ApiError 42, TargetError 29, abort Error 454.
  New cases exercised: midExpiry mid-address expiry arriving 499 (403 after address end),
  nearExpiry 325, missingTwice (2 upload rounds) 295, piecesBusy 503 215, piecesSilence 101,
  piecesDelay 209, abortDuringBackoff 307 arm (abort while paused between tries),
  abortDuringApiWait 233 arm, boxEdited 310. Aborted rounds 454, max end after abort 48 ms,
  no requests after abort, no address in error/outcome, no unhandled rejection.
- Earlier run (seeds 9101..9106, 6x340) found only stand-in/fuzzer bugs: bundle race on
  .fuzz-bundle.mjs under parallel start, and abortAtMs placeholder 1_000_000 making the
  abort-end measurement negative (false sent-after-abort on the in-flight /source/large call).
  Both fixed in the script. 3 processes crashed at start due to the bundle race (counted 0).
- Task 5 checks: vitest large-push + box-large + push: 53 passed; typecheck ok; lint ok
  (warnings only, pre-existing); format:check ok after biome format fixed the new test.
