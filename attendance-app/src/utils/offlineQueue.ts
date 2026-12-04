import AsyncStorage from '@react-native-async-storage/async-storage';
import { kioskSyncOffline } from '../api/client';
import { setLocalOnBreak } from './breakState';
import { setConfirmedTotalMinutesToday, addEstimatedOfflineBreakMinutes } from './breakMinutesCache';
import { clearLocalCheckedInToday } from './checkinState';
import { logAttempt } from './attemptLog';

const STORAGE_KEY = 'kiosk_offline_queue_v1';
// Prefix for a best-effort backup of a queue value that failed to
// JSON.parse, so a corrupted read has *some* recovery path (pulled off the
// device later) instead of every still-unsynced check-in just vanishing
// with no trace. Suffixed with a timestamp (see readQueue) rather than one
// fixed key, so a second corruption event before anyone's retrieved the
// first backup doesn't just overwrite and lose it too.
const CORRUPTED_BACKUP_KEY_PREFIX = 'kiosk_offline_queue_v1_corrupted_backup_';

export type QueuedCheckin = {
  clientId: string;
  pin: string;
  type: 'IN' | 'OUT' | 'BREAK_START' | 'BREAK_END';
  ot: boolean;
  timestamp: string; // ISO -- the real moment the employee tapped, not whenever this eventually syncs
  branch: string | null; // this device's configured branch (see deviceBranch.ts) AT THE TIME OF THE TAP -- captured here, not re-read at sync time, in case the device's branch setting changes in between; meaningless for BREAK_START/BREAK_END, always null there
  shift: string | null; // the shift the employee picked (IN only -- always null for OUT/BREAK_START/BREAK_END); server ignores it for OUT and falls back to the admin-set schedule if null
  // IN only, Special Shift only -- true when the picked Special Shift's own
  // span crosses midnight, mirroring kioskCheckin's identically-named param.
  // Added 2026-10-06: before this field existed, a Special Shift that ended
  // up queued (offline from the start, or a live attempt that dropped
  // mid-request) synced with its shift string surviving but this flag
  // missing, so recordOfflineSyncedAttendance_ never wrote tomorrow's
  // Schedule cell for an overnight span -- see that function's own comment.
  specialShiftSpansNextDay?: boolean;
  breakDurationMinutes?: number; // BREAK_START only -- the employee's own pick (15/30/45/60), see handleKioskBreak_ server-side; absent for every other type
  // BREAK_END only -- this session's own locally-estimated duration, already
  // added to the on-device running total (see breakMinutesCache.ts) at
  // enqueue time. Kept here so flushQueue can precisely UNDO exactly this
  // amount if this specific entry later gets permanently rejected by the
  // server -- without it there'd be no way to know how much to revert.
  breakSessionMinutes?: number;
  // The employee's name as looked up at tap time -- display-only, for the
  // Admin screen's parked list. The main reason an entry parks is
  // 'not_found' after an admin changed that employee's PIN, at which point
  // the old PIN alone no longer identifies anyone. Optional: entries queued
  // by an older app version won't have it.
  name?: string;
};

function makeClientId(): string {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

async function readQueue(): Promise<QueuedCheckin[]> {
  // One retry, same as writeQueue() below -- a native-module hiccup on a
  // read is just as likely to be transient as one on a write, so an
  // employee tapping Confirm shouldn't see "could not save" over a single
  // blip that a retry would have silently ridden out. A failure that
  // survives the retry is deliberately NOT swallowed into "empty queue" --
  // it propagates to the caller instead. Silently treating "couldn't read
  // storage" as "empty queue" used to be a second, sneakier way to lose
  // data: enqueueCheckin would then push its one new entry onto that
  // fake-empty array and write it back, permanently overwriting however
  // many earlier unsynced check-ins were actually sitting in storage.
  // Every caller runs this inside withQueueLock and is expected to treat a
  // throw as "don't know the real state, don't touch storage" rather than
  // press on with a guess.
  let raw: string | null;
  try {
    raw = await AsyncStorage.getItem(STORAGE_KEY);
  } catch {
    raw = await AsyncStorage.getItem(STORAGE_KEY); // let this one throw for real if it fails again
  }
  if (!raw) return [];
  try {
    return JSON.parse(raw);
  } catch {
    // The stored queue is corrupted -- shouldn't normally happen (e.g. a
    // partial write from the app being killed mid-save). Stash the raw
    // value under a separate key so it's recoverable from the device later,
    // THEN reset STORAGE_KEY to a valid empty array.
    //
    // The backup is AWAITED and must succeed before the reset runs (fixed
    // 2026-12-04 -- code review): it used to be fire-and-forget with its
    // error swallowed while the reset itself was awaited, so a failed
    // backup still wiped the queue. The likeliest cause of the original
    // partial write -- device storage nearly full -- is exactly what makes
    // that backup write fail too, so this wasn't a far-fetched combination:
    // every unsynced check-in would vanish with no copy anywhere. Now a
    // failed backup throws instead (after one retry, same as writeQueue),
    // which every caller already treats as "don't know the real state,
    // don't touch storage": enqueueCheckin reports "could not save" rather
    // than overwriting, flushQueue stops the pass, and the raw corrupted
    // value stays in place for the next attempt to back up properly.
    const backupKey = CORRUPTED_BACKUP_KEY_PREFIX + Date.now();
    try {
      await AsyncStorage.setItem(backupKey, raw);
    } catch {
      await AsyncStorage.setItem(backupKey, raw); // let this one throw for real if it fails again
    }
    // Reset STORAGE_KEY itself -- also AWAITED: this and every caller's own
    // writeQueue() target the same key inside one withQueueLock call, so
    // firing it off without waiting could let it land AFTER e.g.
    // enqueueCheckin's write and erase what was just legitimately saved.
    // Still swallowed on failure -- the backup above already succeeded, so
    // a reset that can't complete just means the same corruption is
    // detected (and backed up again, harmlessly) next time.
    await AsyncStorage.setItem(STORAGE_KEY, '[]').catch(() => {});
    console.warn('[offlineQueue] stored queue was corrupted; backed up and reset to empty');
    return [];
  }
}

// Entries the server permanently refused for a reason that is NOT about the
// tap itself (see PARK_ERRORS below) -- kept on the device instead of being
// deleted, so an admin can see them on the Admin screen and enter them by
// hand ("เพิ่มเวลาเข้า-ออกงานย้อนหลัง"). Never auto-cleared.
const PARKED_KEY = 'kiosk_offline_queue_v1_parked';

export type ParkedCheckin = QueuedCheckin & { error: string; message: string; parkedAt: string };

// Same corruption handling as readQueue: a value that won't parse is backed
// up (awaited, must succeed) and then reset, so one bad write can't wedge
// parking forever. Throws if the read or the backup fails -- flushQueue then
// leaves that one entry in the main queue (skipping only its PIN), never
// parks onto a fake-empty list that would overwrite what's already parked.
async function readParked(): Promise<ParkedCheckin[]> {
  let raw: string | null;
  try {
    raw = await AsyncStorage.getItem(PARKED_KEY);
  } catch {
    raw = await AsyncStorage.getItem(PARKED_KEY); // one retry, same as readQueue
  }
  if (!raw) return [];
  try {
    return JSON.parse(raw);
  } catch {
    await AsyncStorage.setItem(PARKED_KEY + '_corrupted_backup_' + Date.now(), raw);
    await AsyncStorage.setItem(PARKED_KEY, '[]').catch(() => {});
    return [];
  }
}

// null (not []) when the list can't be read, so the Admin screen can warn
// instead of showing "nothing parked" -- an unreadable list silently looking
// empty is exactly how a parked tap would get missed.
export async function getParkedCheckins(): Promise<ParkedCheckin[] | null> {
  return withQueueLock(readParked).catch(() => null);
}

// Caller must already hold withQueueLock. Covers the one window where an
// entry is in BOTH lists (parked fine, then the main-queue write failed): if
// a later pass then syncs it -- or the server says it's already recorded --
// it must not stay listed as "add by hand", or an admin would enter it a
// second time. Best-effort: the tap itself is already safely recorded at
// this point, so a failure here only leaves a stale listing behind.
async function clearFromParked(clientId: string): Promise<void> {
  try {
    const parked = await readParked();
    if (parked.some((p) => p.clientId === clientId)) {
      await AsyncStorage.setItem(PARKED_KEY, JSON.stringify(parked.filter((p) => p.clientId !== clientId)));
    }
  } catch {}
}

// Admin-only, after entering a parked tap by hand -- removes exactly that
// entry. Under withQueueLock since flushQueue appends to this same key
// inside the lock; an unlocked write here could erase an entry parked in
// between. Throws on failure so the Admin screen can say it didn't work
// rather than the entry silently reappearing.
export async function removeParkedCheckin(clientId: string): Promise<void> {
  await withQueueLock(async () => {
    const parked = await readParked();
    await AsyncStorage.setItem(PARKED_KEY, JSON.stringify(parked.filter((p) => p.clientId !== clientId)));
  });
}

// How flushQueue treats each non-success response, split three ways
// (2026-12-04, code review -- previously ANYTHING other than
// network_error/timeout was deleted outright, including errors that say
// nothing about the tap: a rotated API key ('unauthorized'), a garbled
// request ('unknown_action'), or a server-side outage that happened to
// return an error JSON. One key rotation while taps were queued would have
// silently deleted all of them -- a direct violation of the zero-data-loss
// rule.)
//
// DROP: the server checked THIS tap against the employee's real state --
// 'duplicate' (already recorded) or a break-state conflict. Dropping the
// break-state codes is unchanged, pre-existing behavior, kept on purpose:
// parking them was tried (2026-12-04) and review showed the server checks
// break state BEFORE its duplicate guard, so an already-recorded BREAK_END
// re-sent (double tap, or a live request that landed but timed out
// client-side) comes back 'not_on_break', not 'duplicate' -- parking it
// would tell the admin to add a break row that already exists. The genuine
// gap (a break whose matching IN/BREAK_START/OUT is still queued on ANOTHER
// branch's tablet) is real but needs its own cross-device design.
const DROP_ERRORS = new Set(['duplicate', 'already_on_break', 'not_on_break', 'not_clocked_in', 'already_clocked_out']);
// PARK: permanent too (retrying won't help) but the tap may well be real --
// 'inactive' for a last-day OUT that only synced after the admin
// deactivated the employee, 'not_found' after the admin changed that
// employee's PIN. Kept on the device for an admin to enter by hand.
const PARK_ERRORS = new Set(['not_found', 'inactive', 'bad_request']);
// Everything else (network_error, timeout, unauthorized, unknown_action, and
// any code not listed above) is treated as RETRY: left in the queue,
// that PIN skipped for the rest of this pass, retried next pass. An unknown
// code defaults here on purpose -- a stuck entry is visible (Admin screen's
// stuck-queue banner), a deleted one is not.

async function writeQueueOnce(queue: QueuedCheckin[]): Promise<void> {
  await AsyncStorage.setItem(STORAGE_KEY, JSON.stringify(queue));
}

// One retry (a native-module hiccup is usually transient) before giving up.
// Unlike before, a persistent failure now THROWS instead of being silently
// swallowed -- callers (enqueueCheckin) must never tell the employee
// "saved" when it wasn't actually saved.
async function writeQueue(queue: QueuedCheckin[]): Promise<void> {
  try {
    await writeQueueOnce(queue);
  } catch {
    await writeQueueOnce(queue); // let this one throw for real if it fails again
  }
}

// Serializes every read-modify-write against the queue. Without this,
// enqueueCheckin (an employee tapping right now) and flushQueue (syncing an
// older entry in the background) could each read their own snapshot and
// write it back independently -- whichever finished last would win,
// silently discarding whatever the other had just added. The employee
// would still see "Saved offline" (queueOffline shows that only after its
// own write resolves), but the entry itself would already be gone.
let queueLock: Promise<unknown> = Promise.resolve();
function withQueueLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = queueLock.then(fn, fn);
  queueLock = run.then(() => undefined, () => undefined); // keep the chain alive even if fn rejects
  return run;
}

/**
 * Records a check-in locally right away and queues it for background sync.
 * Returns { success: false } if it could not actually be persisted -- the
 * caller must NOT show a "saved offline" confirmation in that case (see
 * KioskScreen's queueOffline), since there would be nothing there to sync.
 */
export async function enqueueCheckin(
  pin: string,
  type: 'IN' | 'OUT' | 'BREAK_START' | 'BREAK_END',
  ot: boolean,
  branch: string | null,
  shift: string | null,
  breakDurationMinutes: number | undefined,
  breakSessionMinutes: number | undefined,
  specialShiftSpansNextDay: boolean | undefined,
  // The moment the employee tapped Confirm, captured by the caller BEFORE
  // any network attempt -- not "now". On the dropped-mid-request fallback
  // this function only runs after kioskCheckin's 3s timeout (plus
  // getDeviceBranch etc.), so stamping it here used to record an on-time
  // 08:59:58 tap as ~09:00:01 and could flag it Late (fixed 2026-12-04).
  // Safe against double-recording: if that live request did land, the
  // server's duplicate guard (isWithinDuplicateGuard_, Attendance.gs)
  // compares |delta| in both directions, so this slightly-earlier stamp is
  // still caught as 'duplicate'.
  tappedAt: string,
  name: string
): Promise<{ success: true; clientId: string } | { success: false }> {
  const entry: QueuedCheckin = {
    clientId: makeClientId(),
    pin,
    type,
    ot,
    timestamp: tappedAt,
    branch,
    shift,
    breakDurationMinutes,
    breakSessionMinutes,
    specialShiftSpansNextDay,
    name
  };
  try {
    await withQueueLock(async () => {
      const queue = await readQueue();
      queue.push(entry);
      await writeQueue(queue);
    });
    return { success: true, clientId: entry.clientId };
  } catch {
    return { success: false };
  }
}

// -1 (not 0) when the queue can't be read, so the Admin screen can warn.
// Since readQueue no longer resets a corrupted queue whose backup fails
// (storage full), a read failure can now persist -- every offline tap shows
// "could not save" until storage is freed -- and returning 0 here would
// hide the cause from the one screen an admin would check.
export async function getQueueLength(): Promise<number> {
  return withQueueLock(async () => (await readQueue()).length).catch(() => -1);
}

/**
 * Epoch ms of the oldest still-queued entry's own tap timestamp, or null if
 * the queue is empty (or unreadable). Since 2026-10-01, flushQueue only
 * skips entries for a pin that's already failed THIS pass (see its own doc
 * comment) -- a single stuck entry no longer blocks every OTHER employee's
 * entries, but it still blocks that ONE employee's own later entries
 * (preserving their action order), so this oldest-queued age is still worth
 * surfacing: a pin stuck for a long time still means that one person's own
 * taps (e.g. a real BREAK_END) aren't landing. Gives AdminScreen something
 * to show so that's visible instead of invisible.
 */
export async function getOldestQueuedAt(): Promise<number | null> {
  return withQueueLock(async () => {
    const queue = await readQueue();
    if (queue.length === 0) return null;
    return new Date(queue[0].timestamp).getTime();
  }).catch(() => null);
}

/**
 * Tries to sync every queued entry, oldest first PER EMPLOYEE (pin) --
 * every request already carries its own real tap timestamp, and the
 * server evaluates state as-of that timestamp (isWithinDuplicateGuard_,
 * findTodayFirstInLog_, isOnShiftToday_, etc.), not HTTP arrival order, so
 * strict FIFO across DIFFERENT employees was never actually required for
 * correctness -- only each employee's OWN entries need to stay in order
 * (an IN always attempted before that same employee's later OUT/Break).
 *
 * Before 2026-10-01 this stopped the ENTIRE pass at the first
 * network_error/timeout, meaning one employee's stuck entry (e.g. a
 * request that keeps timing out for reasons specific to it, not a real
 * device-wide outage) silently blocked every OTHER employee's queued
 * entries too, with the Kiosk still showing "Saved offline" at tap time --
 * the real incident this fixed: Shunya/Shiki/Mayuki's OUT taps never
 * reaching AttendanceLog because they were queued behind someone else's
 * stuck entry on the same shared device. Now: a pin that fails with
 * network_error/timeout is skipped for the REST of this pass only (not
 * removed -- still retried from the top next pass, see useOfflineSync's
 * 30s interval), while every other pin's entries keep being attempted in
 * the same pass. A device that's genuinely fully offline still behaves
 * the same as before (every pin fails, nothing syncs, same total cost).
 *
 * Safe to call repeatedly/concurrently isn't guaranteed -- callers should
 * serialize their own calls (see useOfflineSync).
 *
 * Storage access is serialized via withQueueLock, but each network call
 * (kioskSyncOffline) runs OUTSIDE the lock -- so an employee tapping the
 * kiosk right now isn't stuck waiting on a slow server response for
 * someone else's already-queued entry before they can even see "Saved
 * offline" for their own tap.
 */
export async function flushQueue(): Promise<{ synced: number; remaining: number }> {
  let synced = 0;
  // Pins that already failed with network_error/timeout this pass -- see
  // this function's own doc comment. Reset on every flushQueue call, so
  // the next pass (30s later, or on reconnect) always retries everyone
  // from scratch.
  const failedPins = new Set<string>();

  while (true) {
    // A read failure here (readQueue() can now throw, see above) means we
    // don't actually know what's queued -- stop this pass rather than
    // treat it as "nothing queued" and silently skip everyone waiting to
    // sync. useOfflineSync retries every 30s / on reconnect regardless.
    let next: QueuedCheckin | null;
    try {
      next = await withQueueLock(async () => {
        const queue = await readQueue();
        return queue.find((e) => !failedPins.has(e.pin)) ?? null;
      });
    } catch {
      break;
    }
    if (!next) break; // either truly empty, or every remaining entry's pin already failed this pass

    const res = await kioskSyncOffline(
      next.pin,
      next.type,
      next.ot,
      next.timestamp,
      next.clientId,
      next.branch,
      next.shift ?? undefined,
      next.breakDurationMinutes,
      next.specialShiftSpansNextDay
    );

    try {
      await withQueueLock(async () => {
        // Re-read fresh here -- not the array captured above -- since
        // enqueueCheckin may have added (or, at least in principle,
        // something else may have removed) entries while the network call
        // above was in flight. Remove by clientId, not index 0, so this
        // only ever drops the exact entry just attempted, wherever it now
        // sits in the (possibly changed) list.
        const queue = await readQueue();
        const idx = queue.findIndex((e) => e.clientId === next.clientId);
        if (idx === -1) return; // already gone somehow -- nothing to do

        if (!res.success) {
          const park = PARK_ERRORS.has(res.error);
          // Not a verdict on this tap (offline, timeout, auth/config
          // problem, unknown error) -- leave this ONE pin's remaining
          // entries queued and skip them for the rest of this pass (see doc
          // comment above), instead of stopping everyone. See DROP_ERRORS/
          // PARK_ERRORS for why anything unrecognized lands here.
          if (!park && !DROP_ERRORS.has(res.error)) { failedPins.add(next.pin); return; }
          if (park) {
            // Written BEFORE the entry leaves the main queue -- a tap is
            // always in at least one of the two lists, never neither. If
            // parking fails, the entry stays queued and only THIS pin is
            // skipped for the pass (not a whole-pass stop, which would leave
            // the same entry first in line every 30s and stall every other
            // employee's sync too). The clientId check covers the one
            // leftover window: parked fine but the writeQueue below failed,
            // so the next pass re-sends it and lands here again.
            try {
              const parked = await readParked();
              if (!parked.some((p) => p.clientId === next.clientId)) {
                parked.push({ ...next, error: res.error, message: res.message, parkedAt: new Date().toISOString() });
                await AsyncStorage.setItem(PARKED_KEY, JSON.stringify(parked));
              }
            } catch {
              failedPins.add(next.pin);
              return;
            }
          }
          queue.splice(idx, 1);
          await writeQueue(queue);
          if (res.error === 'duplicate') await clearFromParked(next.clientId);
          // Logged for EVERY entry that leaves the queue without syncing,
          // every type (before 2026-12-04 only break entries were, so a
          // dropped IN/OUT left no trace at all) -- an admin reviewing the
          // Connection Log (AdminScreen.tsx) needs the full trail to
          // reconstruct what happened for a specific employee. Not awaited,
          // same fire-and-forget convention as every other best-effort
          // write in this file.
          logAttempt({
            timestamp: Date.now(),
            action: park ? 'kioskSyncOffline_parked' : 'kioskSyncOffline_dropped',
            result: 'rejected',
            message: `${next.type} for pin ${next.pin} at ${next.timestamp} ${park ? 'kept on device for admin' : 'dropped'}: ${res.error}`
          });
          if (next.type === 'BREAK_START' || next.type === 'BREAK_END') {
            // A dropped Break entry must not leave the on-device marker (see
            // breakState.ts) stuck on whatever queueOffline optimistically
            // guessed when it was first enqueued -- correct it from the
            // rejection reason instead of blindly resetting to false:
            // already_on_break means the TRUE state is on-break (some other
            // BREAK_START already won), so the marker must become true, not
            // false, or the button would keep showing "Start Break" to
            // someone who actually needs "Back from Break". The other
            // rejections (not_on_break/not_clocked_in/already_clocked_out)
            // all genuinely mean "not on break". "duplicate" and anything
            // else (not_found/inactive/bad_request) are left untouched --
            // for duplicate specifically, the marker is already correct from
            // whichever earlier same-type tap actually succeeded. Not
            // awaited, same as every other setLocalOnBreak call. The
            // already_on_break correction has no real "since when" to set
            // (some OTHER tap is the one actually on break server-side, and
            // its true start time isn't known here) -- "now" is the least-
            // wrong guess available, same accepted-estimate spirit as the
            // rest of this offline break-minutes design.
            if (res.error === 'already_on_break') {
              setLocalOnBreak(next.pin, new Date().toISOString());
            } else if (res.error === 'not_on_break' || res.error === 'not_clocked_in' || res.error === 'already_clocked_out') {
              setLocalOnBreak(next.pin, null);
            }
          }
          if (next.type === 'BREAK_END' && next.breakSessionMinutes != null && res.error !== 'duplicate') {
            // Same "duplicate" exclusion as the setLocalOnBreak correction
            // above, and for the same reason: 'duplicate' means an earlier
            // sibling entry with the same type already synced and IS the
            // real source of truth (its own totalMinutesUsedToday already
            // corrected the cache via setConfirmedTotalMinutesToday) --
            // reverting THIS entry's minutes on top of that would incorrectly
            // undo real, already-confirmed usage. For every other permanent
            // rejection, this entry's own session minutes were optimistically
            // added to the running estimate when it was first queued (see
            // queueOffline) and will never sync to correct it any other way
            // -- undo exactly this entry's contribution instead of leaving it
            // stuck in the estimate for the rest of the day.
            addEstimatedOfflineBreakMinutes(next.pin, -next.breakSessionMinutes);
          }
          if (next.type === 'IN' && res.error !== 'duplicate') {
            // Any permanent rejection OTHER than duplicate (not_found/
            // inactive/bad_request -- 'already_clocked_in' no longer exists
            // as of 2026-10-02, see Attendance.gs's recordAttendance_/
            // recordOfflineSyncedAttendance_: a same-day duplicate IN is now
            // recorded like any other tap instead of rejected) means this IN
            // never actually landed -- revert the optimistic marker
            // queueOffline set at enqueue time, so the morning auto-select
            // doesn't keep silently skipping IN for a check-in that never
            // really happened. The IN button itself was never blocked either
            // way.
            //
            // 'duplicate' is left alone deliberately, NOT because it proves
            // an earlier same-type IN synced -- unlike the Break guard above
            // (sameTypeOnly), recordAttendance_'s duplicate guard is
            // type-agnostic (rejects within 60s of the employee's last log
            // row of ANY type), so a rejected IN's "duplicate" could equally
            // mean some unrelated OUT/Break row landed moments earlier. That
            // makes the true state genuinely undecidable from this response
            // alone; clearing here would be just as likely to wrongly erase
            // a real check-in (a genuine accidental double-tap where the
            // first IN did succeed) as leaving it is to wrongly keep a
            // phantom one. Left as-is as the least-surprising default --
            // still only ever a wrong PRE-SELECTION, never a blocked tap.
            clearLocalCheckedInToday(next.pin);
          }
          return;
        }

        queue.splice(idx, 1);
        synced++;
        await writeQueue(queue);
        await clearFromParked(next.clientId);
        if (next.type === 'BREAK_END' && res.success && res.totalMinutesUsedToday != null) {
          // Ground truth is now known -- overwrite the on-device running
          // estimate (see breakMinutesCache.ts) instead of leaving it as
          // whatever this device guessed while offline. Not awaited, same
          // as every other best-effort cache write in this file.
          setConfirmedTotalMinutesToday(next.pin, res.totalMinutesUsedToday);
        }
      });
    } catch {
      // Couldn't persist the post-sync queue update -- stop rather than
      // risk re-attempting (and double-recording) this same entry on the
      // next pass against storage we now can't trust.
      break;
    }
  }

  // -1 here means "couldn't read the count" (a storage failure), never a
  // real queue length -- no current caller inspects `remaining` (useOfflineSync
  // discards it), but a future one must not treat -1 as a literal count.
  const remaining = await withQueueLock(async () => (await readQueue()).length).catch(() => -1);
  return { synced, remaining };
}
