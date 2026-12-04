/**
 * Check-in/out logic: explicit IN/OUT type from the Kiosk, duplicate-scan guard.
 */

var DUPLICATE_GUARD_MS = 60 * 1000; // reject re-scans within 60s of the last log for the same employee
// Half Day Leave: the business runs this as one of exactly two FIXED,
// known half-shifts (confirmed 2026-10-02) -- "AM" (works the morning
// half, 8:00-12:30, off in the afternoon -- ลาบ่าย) and "PM" (works the
// afternoon half, 12:30-17:00, off in the morning -- ลาเช้า, which CAN
// still earn real OT). Embedding the real H:MM range directly in the
// label (same convention "Event Full Day 8:00-17:00" already uses) is
// deliberate -- isLate_/getShiftStartTime_/getShiftEndTime_/
// minutesPastShiftEnd_ all just regex-match the first/last "H:MM" anywhere
// in the string, so this reuses every bit of existing Late/OT machinery
// for free, instead of a plain "Half Day X Leave" label with no parseable
// time, which used to leave Late wrongly TRUE (computed against whatever
// shift the employee picked before the admin corrected it) and, worse,
// silently zero out genuinely-earned ลาเช้า OT the moment Recompute ran
// (no end time to compute OT against) -- see previewRecomputeLateAndOt_'s
// own comments for the rest of this fix.
// 'Event Full Day 8:00-17:00' / 'Event Half Day 8:00-12:30' (renamed +
// split from the original single 'Event 8:00-17:00', 2026-10-20): both are
// still just "Event" shifts to every piece of Late/OT/absence logic in
// this codebase -- isEventShift_'s /^Event\b/ prefix match, and therefore
// isNoLateNoOtShift_/eventShiftOverrideTimestamp_/every later Report/
// Dashboard/PDF read, treat them completely identically (no Late, no OT,
// recorded IN/OUT forced to the embedded time regardless of the real tap).
// The TWO labels exist purely so the Schedule sheet records which kind of
// event day it was -- an admin looking back later can tell "came for the
// whole event" from "came for just the half-day session" at a glance,
// even though neither one affects a single number anywhere in payroll.
// Deliberately kept the H:MM suffix in both names (rather than a bare
// "Event Full Day"/"Event Half Day" with the time looked up separately) --
// this codebase has no name-to-time mapping table anywhere, every Late/OT/
// forced-timestamp calculation parses the time straight out of the shift
// string itself, and building a separate mapping just for these two was
// explicitly declined as unnecessary complexity for what a slightly longer
// label already solves with zero new code.
// 'Special 8:30-17:30': an admin-picked, FIXED version of the "Special"
// shift concept (see isSpecialShift_, isNoLateNoOtShift_) -- same "no Late,
// no OT" treatment as the Kiosk's own free-typed "Special H:MM-H:MM" one-off
// shift, deliberately reusing that exact mechanism (isSpecialShift_ matches
// any string starting with the word "Special", not a maintained list) so
// this needed zero changes to Late/OT computation anywhere -- Japanese OT
// (otEligibleForDay_), Thai OT (resolveThaiOt_), and every later
// recompute/Report/Dashboard/PDF read all already gate on the same check.
// Unlike the two Event shifts above, the real tap time is still what's
// recorded for Special -- only Late/OT math is skipped on top of it.
var SHIFTS = ['7:00-16:00', '7:30-16:30', '8:00-17:00', '8:30-17:30', '7:00-17:00', '7:00-17:30', '8:00-18:00', '8:00-18:30', 'Event Full Day 8:00-17:00', 'Event Half Day 8:00-12:30', 'Special 8:30-17:30', 'Annual Leave', 'Sick Leave', 'Unpaid Leave', 'Paid Special Leave', 'Substitutional Leave', 'Maternity Leave', 'Half Day Annual Leave AM 8:00-12:30', 'Half Day Annual Leave PM 12:30-17:00', 'Half Day Sick Leave AM 8:00-12:30', 'Half Day Sick Leave PM 12:30-17:00', 'Half Day Unpaid Leave AM 8:00-12:30', 'Half Day Unpaid Leave PM 12:30-17:00', 'Holiday'];
// Shift values that mean "nobody's expected in at all that day" -- as
// opposed to a blank cell (not scheduled yet) or a Half Day Leave entry
// (still expected in for half the day, via one of the "Half Day ..." SHIFTS
// entries above). Used wherever a scheduled-but-not-working day should be excluded from an
// absence/attendance check: "Annual Leave", "Sick Leave", "Unpaid Leave"
// and "Paid Special Leave" are one person's own day off (paid or not
// doesn't matter here, just whether they're expected in); "Substitutional
// Leave" is identical to "Paid Special Leave" in every computation (same
// full-day-off treatment, same no-Late/no-OT), kept as its own label only
// so the Schedule sheet records WHY the day's off -- a genuine Paid
// Special Leave entitlement vs. a day taken in lieu of having worked a
// weekend/Holiday -- and so Summary/Report/PDF total them separately (see
// LEAVE_COUNT_TYPES, Report.gs). "Maternity Leave" is the same full-day-off
// treatment too, deliberately left OUT of LEAVE_COUNT_TYPES (no half-day
// variant either) -- it doesn't need its own tally column on Summary/PDF,
// just to not count against absence/Late/OT like every other leave type
// here. "Holiday" is the whole company closed.
var FULL_DAY_OFF_SHIFTS = ['Annual Leave', 'Sick Leave', 'Unpaid Leave', 'Paid Special Leave', 'Substitutional Leave', 'Maternity Leave', 'Holiday'];
var BRANCHES = ['PP', 'TL']; // Phrom Phong, Thonglor -- Schedule sheet row order: this branch order first, then Japanese before Thai within each branch

/**
 * Validates a kiosk device's reported branch (see attendance-app's
 * deviceBranch.ts) for the AttendanceLog's PunchBranch column. Blank rather
 * than a rejection for anything unrecognized -- an older app build that
 * never sends this, or a device that's never had its branch configured
 * yet, should still record the check-in normally; this is supplementary
 * metadata, not a requirement. Shared by recordAttendance_ (live) and
 * recordOfflineSyncedAttendance_ (queued sync) so both apply the exact
 * same rule.
 */
function normalizePunchBranch_(branch) {
  return BRANCHES.indexOf(branch) !== -1 ? branch : '';
}

// Every employee can pick from these 3 at the Kiosk; a handful of people
// also have one or more of their own (Employees.ExtraShift, blank for
// everyone else) -- e.g. Kahana's 8:30-17:30, Shunya's 7:00-17:00, 8:00-18:00,
// AND 8:00-18:30 (comma-separated in the one cell -- see shiftChoicesFor_).
// Kept separate from SHIFTS (which also lists every Leave/Holiday value,
// none of which an employee should ever pick for themselves at check-in).
var STANDARD_SHIFT_CHOICES = ['7:00-16:00', '7:30-16:30', '8:00-17:00'];

/**
 * True if a value looks like a real clock-time shift an employee could
 * genuinely be scheduled for -- shaped like "H:MM-H:MM" AND a real SHIFTS
 * entry (so it can never be a Leave/Holiday/Event label, and never a typo'd
 * time that isn't in the canonical list the Schedule sheet's own dropdown
 * uses). Shared by shiftChoicesFor_ below (what's actually OFFERED at the
 * Kiosk -- a bad Employees.ExtraShift is filtered out here and simply never
 * becomes pickable, not just flagged after the fact) and
 * checkEmployeesSheet_ in HealthCheck.gs (what's reported as WRONG in the
 * Employees sheet), so the two can never disagree about what counts as
 * valid.
 */
function isValidShiftChoice_(value) {
  return /^\d{1,2}:\d{2}-\d{1,2}:\d{2}$/.test(value) && SHIFTS.indexOf(value) !== -1;
}

/**
 * Splits a raw Employees.ExtraShift cell into its individual pieces --
 * comma-separated when an employee has more than one extra shift (e.g.
 * Shunya's "7:00-17:00, 8:00-18:30"), trimmed, blanks dropped. Does NOT
 * validate each piece (see isValidShiftChoice_) -- shared as-is by
 * shiftChoicesFor_ below (Attendance.gs) and checkEmployeesSheet_
 * (HealthCheck.gs) so the two can never disagree about how the cell is
 * split, only about whether a given piece is valid.
 */
function parseExtraShifts_(raw) {
  return String(raw || '')
    .split(',')
    .map(function (s) { return s.trim(); })
    .filter(function (s) { return s; });
}

/** The list a given employee sees on the Kiosk's shift picker -- the 3 standard choices, plus their own ExtraShift value(s) if valid (see isValidShiftChoice_ -- an invalid one is silently omitted, not offered broken). ExtraShift can hold more than one shift for the same employee, comma-separated in the one cell (see parseExtraShifts_). Trimmed, so a stray leading/trailing space from a manual Employees-sheet edit doesn't silently break the round-trip match in normalizeShiftChoice_ below. */
function shiftChoicesFor_(emp) {
  var choices = STANDARD_SHIFT_CHOICES.slice();
  var extras = parseExtraShifts_(emp.ExtraShift);
  for (var i = 0; i < extras.length; i++) {
    if (isValidShiftChoice_(extras[i]) && choices.indexOf(extras[i]) === -1) choices.push(extras[i]);
  }
  return choices;
}

/**
 * Validates a Kiosk-submitted shift choice against what this specific
 * employee is actually allowed to pick (their own shiftChoicesFor_) --
 * never trusts the raw value straight from the request. Blank for
 * anything not on their list (an older app build that never sends this, a
 * stale cached shift list from before an ExtraShift was added/removed, or
 * a tampered request) -- callers fall back to the admin-set schedule in
 * that case, same as before this feature existed.
 */
function normalizeShiftChoice_(emp, shift) {
  var trimmed = String(shift || '').trim();
  if (!trimmed) return '';
  return shiftChoicesFor_(emp).indexOf(trimmed) !== -1 ? trimmed : '';
}

/**
 * Overwrites today's cell in the "Schedule YYYY-MM" sheet (this employee's
 * row, this day's column) with the shift they actually picked at check-in
 * -- so the sheet ends up showing what really happened, not just what was
 * planned (including replacing a Leave/Holiday label there, if that's what
 * was scheduled but they came in and worked anyway -- intentional, not a
 * bug: Sheets' own Version History is the audit trail for "what did this
 * cell used to say"). Fails open (does nothing) if that month's sheet, or
 * this employee's row in it, doesn't exist yet. Uses findScheduleCell_
 * (Report.gs) -- the same lookup getScheduledShift_ reads with -- so the
 * two can never disagree about which cell they mean.
 *
 * Callers must wrap this in try/catch, not call it bare: a Sheets API
 * error here (quota, transient failure) must never take the actual
 * check-in down with it -- seconds matter on this path (see
 * KIOSK_TIMEOUT_MS in attendance-app), and there's no scenario where
 * failing the whole check-in over a schedule-sheet cosmetic write is the
 * right tradeoff.
 */
// No locking here, deliberately, same as the read side (getScheduledShift_/
// findScheduleCell_ have never taken one either). A LockService lock would
// only serialize this function against ITSELF -- it wouldn't protect
// against the one real structural race (an admin's "Create/Update Schedule +
// Salary Sheet", which re-sorts every row and doesn't take this lock
// either), so it would add latency on this tight check-in-timeout path for
// near-zero actual protection. What DOES make this safe in practice: two
// concurrent check-ins are two different employees' rows almost always
// (the same employee re-checking in within a short window is already
// blocked by DUPLICATE_GUARD_MS well before either tap gets here), so a
// same-cell collision needs both a same-employee double-tap AND an
// admin-triggered resort landing in the same instant -- accepted as a rare
// edge case, same as every other unlocked Schedule-sheet read in this
// codebase.
function writeScheduleShiftCell_(employeeId, date, shiftValue) {
  var loc = findScheduleCell_(employeeId, date);
  if (!loc) return;
  // The common case is an employee picking the shift that's already
  // correctly scheduled for them that day -- findScheduleCell_ already has
  // the current value in memory at zero extra read cost, so skip the
  // setValue() round trip entirely when there's nothing to change. Saves a
  // write (and its latency/quota cost) on the live check-in path for the
  // majority of picks, not just the rare ExtraShift ones.
  var current = String(loc.values[loc.rowIndex][loc.dayCol] || '').trim();
  if (current === shiftValue) return;
  loc.sheet.getRange(loc.rowIndex + 1, loc.dayCol + 1).setValue(shiftValue);
}
var OT_GRACE_MINUTES = 15; // first 15 min after shift end never counts as Japanese OT (see computeJapaneseOtMinutes_). Thai OT's free period is governed by OT_QUARTER_MINUTES instead (see computeThaiOtQuarters_) -- the two happen to be the same value today, but changing one no longer changes the other.
var JP_OT_CAP_MINUTES = 75; // default Japanese OT cap, in minutes/day -- overridden per employee by Employees.OTMaxMinutes when set
var OT_QUARTER_MINUTES = 15; // Thai OT is counted in whole 15-min blocks, no cap

/**
 * True if timestamp is at or past one full minute after the shift/event's
 * start time on that same calendar day -- e.g. shift 8:00, checking in at
 * 8:00:00 through 8:00:59 is on time, 8:01:00 is late. Finds the first
 * "H:MM" anywhere in the string, so both a plain shift ("7:30-16:30") and a
 * labeled event ("Sports Day 8:00-15:00") work the same way. No match ->
 * never late.
 */
function isLate_(shiftOrEvent, timestamp) {
  var match = shiftOrEvent.match(/(\d{1,2}):(\d{2})/);
  if (!match) return false;
  var shiftStart = new Date(timestamp.getFullYear(), timestamp.getMonth(), timestamp.getDate(), Number(match[1]), Number(match[2]), 0);
  return timestamp.getTime() >= shiftStart.getTime() + 60000;
}

/** Extracts the shift/event's end time (the LAST "H:MM" found), e.g. "8:00-17:00" -> {hour:17,minute:0}. Null if not found. */
function getShiftEndTime_(shiftOrEvent) {
  var matches = shiftOrEvent.match(/(\d{1,2}):(\d{2})/g);
  if (!matches || matches.length < 2) return null;
  var parts = matches[matches.length - 1].split(':');
  return { hour: Number(parts[0]), minute: Number(parts[1]) };
}

/** Extracts the shift/event's start time (the FIRST "H:MM" found), e.g. "8:00-17:00" -> {hour:8,minute:0}. Null if not found. Same "first match" rule as isLate_, just shaped like getShiftEndTime_'s result instead of minutes-since-midnight. */
function getShiftStartTime_(shiftOrEvent) {
  var match = shiftOrEvent.match(/(\d{1,2}):(\d{2})/);
  if (!match) return null;
  return { hour: Number(match[1]), minute: Number(match[2]) };
}

/**
 * For "Event" shifts specifically (e.g. "Event Full Day 8:00-17:00"): the recorded
 * IN/OUT time is always the shift's own start/end time, never the actual
 * tap time -- an admin explicitly asked for event-day attendance to always
 * read as the clean official hours, with no Late flag and no OT, no matter
 * when someone genuinely arrived or left. Returns `actualTimestamp`
 * unchanged for every other shift (or an Event shift with no parseable
 * time), so this is a no-op everywhere else. Uses the same isEventShift_
 * definition as everywhere else that treats Event shifts specially --
 * callers pass whatever's in the Shift column, already known to be that
 * day's scheduled shift text.
 */
function eventShiftOverrideTimestamp_(scheduledShift, actualTimestamp, type) {
  if (!isEventShift_(scheduledShift)) return actualTimestamp;
  var time = type === 'IN' ? getShiftStartTime_(scheduledShift) : getShiftEndTime_(scheduledShift);
  if (!time) return actualTimestamp;
  return new Date(actualTimestamp.getFullYear(), actualTimestamp.getMonth(), actualTimestamp.getDate(), time.hour, time.minute, 0);
}

/** Same /^Event\b/ prefix rule as eventShiftOverrideTimestamp_ -- shared so every "is this an Event day" check (reports/summary included, not just the live check-in write path) agrees on the same definition. */
function isEventShift_(scheduledShift) {
  return !!scheduledShift && /^Event\b/.test(scheduledShift);
}

/**
 * "Special Shift": an employee-picked custom start/end (e.g. "Special
 * 12:00-11:00", possibly spanning into the next day), used for genuinely
 * irregular hours. Unlike Event, deliberately NOT run through
 * eventShiftOverrideTimestamp_ -- Special keeps the real tap time (same
 * "real time is always what's recorded" rule break minutes already follow
 * elsewhere in this app), it just skips Late/OT math on top of that real
 * time. See isNoLateNoOtShift_ below for the shared "no Late, no OT"
 * treatment both Event and Special get everywhere else in the system.
 */
function isSpecialShift_(scheduledShift) {
  return !!scheduledShift && /^Special\b/.test(scheduledShift);
}

/**
 * True only for a well-formed "Special H:MM-H:MM" string sent from the
 * Kiosk -- never trusts the client's format blindly. Deliberately separate
 * from normalizeShiftChoice_ (Special is never one of an employee's own
 * shiftChoicesFor_, by design -- it's a custom one-off, not a pre-approved
 * choice), so that function's own contract/callers stay untouched. Checks
 * actual hour/minute RANGES (0-23 / 0-59), not just digit-count shape --
 * \d{1,2}/\d{2} alone would let "Special 25:99-30:00" through, which would
 * then feed garbage into getShiftStartTime_/getShiftEndTime_ everywhere
 * downstream (Report sheet, Dashboard, My Schedule).
 */
function isValidSpecialShiftSubmission_(raw) {
  var match = String(raw || '').trim().match(/^Special (\d{1,2}):(\d{2})-(\d{1,2}):(\d{2})$/);
  if (!match) return false;
  var startHour = Number(match[1]), startMinute = Number(match[2]);
  var endHour = Number(match[3]), endMinute = Number(match[4]);
  return startHour <= 23 && startMinute <= 59 && endHour <= 23 && endMinute <= 59;
}

/**
 * Shared widening: every existing "is this an Event day" check (Late/OT
 * skip, Dashboard/My-Schedule day classification) needs the exact same
 * treatment for a Special day too -- always reads as on-time, worked, zero
 * OT. Kept as one function so a future third "no Late/no OT" shift type
 * only needs to change this one place, not every call site again.
 */
function isNoLateNoOtShift_(scheduledShift) {
  return isEventShift_(scheduledShift) || isSpecialShift_(scheduledShift);
}

/**
 * isLate_, with the "Event/Special is never Late" rule folded in and a
 * blank scheduledShift short-circuited to false. Pulled out into its own
 * function (2026-10-19) after the exact same
 * `isNoLateNoOtShift_(x) ? false : isLate_(x, t)` ternary was found
 * independently duplicated at three call sites (previewRecomputeLateAndOt_,
 * resolveSpecialOrPickedShift_, recordBackdatedAttendance_) -- the same
 * copy-pasted-formula drift risk this codebase has already been burned by
 * once before (see otEligibleForDay_/resolveThaiOt_'s own history of being
 * extracted for this exact reason). Kept in one place so a future change to
 * "who's exempt from Late" only needs to land once, not be found and
 * re-applied at every call site again.
 */
function lateForScheduledShift_(scheduledShift, timestamp) {
  if (!scheduledShift) return false;
  return isNoLateNoOtShift_(scheduledShift) ? false : isLate_(scheduledShift, timestamp);
}

/**
 * True if `day`'s missing IN or OUT is actually the OTHER half of a
 * genuine overnight Special Shift pairing with the ADJACENT day -- e.g. IN
 * at 23:50 today, OUT at 00:30 tomorrow. recordAttendance_'s own comment
 * explains why an overnight Special Shift writes the SAME "Special ..."
 * string onto both days' Schedule cells; this is what lets this check
 * confirm it's really the same pick, not two coincidentally-adjacent
 * Special Shifts. Without this, every overnight Special Shift falsely
 * reads as "missing OUT" on its IN day AND "missing IN" on its OUT day --
 * two findings for one complete shift. Shared by all three "did this
 * employee forget to punch" detectors (menuFillMissedPunches_'s own check,
 * and HealthCheck.gs's checkMissingAttendance_/checkMissingCheckouts_) so
 * the fix can't independently drift across copies the way this codebase
 * has been burned by before (e.g. the Thai OT eligibility formula's own
 * history).
 *
 * Deliberately scoped to WITHIN the same month only -- a Special Shift
 * picked on the very last day of a month, spanning into the 1st of the
 * next, isn't recognized here (would need a second month's Schedule sheet
 * and AttendanceLog slice); accepted as a narrow, rare edge case rather
 * than adding that cross-month complexity.
 *
 * `missingSide` is 'OUT' (today has an IN with no OUT -- does tomorrow's
 * OUT complete it) or 'IN' (today has an OUT with no IN -- does
 * yesterday's IN complete it). `shiftsByDay`/`hasInByKey`/`hasOutByKey`
 * are the same { day: shift } map and employeeId+'|'+day -keyed presence
 * maps every caller already builds for its own month scan.
 *
 * Considered and rejected as a false-positive risk: a recurring night-
 * shift worker typing the identical "Special H:MM-H:MM" string on several
 * separate, unrelated nights. This does NOT actually confuse the check --
 * for the adjacent day to satisfy this one, a REAL OUT (or IN) row must
 * exist on that SPECIFIC adjacent day for this SAME employee, and an
 * overnight Special Shift's own OUT can only ever land on the day right
 * after its own IN (shifts are a few hours, not 24+), so an unrelated
 * night's IN/OUT always lands one day further out than this check looks --
 * see the worked trace in this function's own commit/review history if
 * revisiting this reasoning.
 */
function overnightSpecialShiftPairSatisfies_(employeeId, shiftsByDay, hasInByKey, hasOutByKey, day, daysInMonth, missingSide) {
  var shift = shiftsByDay[day];
  if (!isSpecialShift_(shift)) return false;
  var adjacentDay = missingSide === 'OUT' ? day + 1 : day - 1;
  if (adjacentDay < 1 || adjacentDay > daysInMonth) return false; // month boundary -- accepted narrow gap, see this function's own doc comment
  if (shiftsByDay[adjacentDay] !== shift) return false; // not the SAME overnight pick -- a coincidentally-different Special shift the next/prev day must not be treated as pairing
  var key = employeeId + '|' + adjacentDay;
  return missingSide === 'OUT' ? !!hasOutByKey[key] : !!hasInByKey[key];
}

/** Minutes actually worked past shift end, or null if the shift/event string has no end time. */
function minutesPastShiftEnd_(shiftOrEvent, outTimestamp) {
  var end = getShiftEndTime_(shiftOrEvent);
  if (!end) return null;
  var shiftEnd = new Date(outTimestamp.getFullYear(), outTimestamp.getMonth(), outTimestamp.getDate(), end.hour, end.minute, 0);
  return Math.round((outTimestamp.getTime() - shiftEnd.getTime()) / 60000);
}

// A few shifts cap Japanese OT on their own -- e.g. "7:00-17:00"/"8:00-18:00"
// (10h) and "8:00-18:30"/"7:00-17:30" (10.5h) are longer than the other
// Japanese shifts (9h), so real OT past that already-long day is capped low
// on purpose. Keyed by the exact Shift string; combined with capMinutes by
// taking whichever is STRICTER (see computeJapaneseOtMinutes_) -- this is a
// ceiling, not a replacement, so it can only lower an employee's own
// tighter OTMaxMinutes further, never loosen it back up past what the
// employee's own cap already restricts. Thai OT never reads this -- it has
// no cap at all (see computeThaiOtQuarters_).
//
// IMPORTANT: any future addition to SHIFTS that's as long as or longer than
// these must be added here too -- "8:00-18:00" and "7:00-17:30" were
// originally added to SHIFTS without this override, silently letting
// Japanese OT run up to the full JP_OT_CAP_MINUTES/OTMaxMinutes on an
// already-10h+ day until caught in code review.
var SHIFT_OT_CAP_MINUTES_OVERRIDE = { '7:00-17:00': 15, '8:00-18:30': 15, '8:00-18:00': 15, '7:00-17:30': 15 };

/**
 * Japanese OT, in minutes: always auto-computed from actual clock-out vs the
 * day's shift end, regardless of which kiosk button was pressed (OUT and
 * OUT OT are equivalent for this group). First 15 min free, capped at
 * capMinutes (defaults to JP_OT_CAP_MINUTES if not given/blank -- see
 * Employees.OTMaxMinutes for the per-employee override) -- or the shift's
 * own fixed cap (see SHIFT_OT_CAP_MINUTES_OVERRIDE), whichever is stricter.
 */
function computeJapaneseOtMinutes_(shiftOrEvent, outTimestamp, capMinutes) {
  var pastEnd = minutesPastShiftEnd_(shiftOrEvent, outTimestamp);
  if (pastEnd === null || pastEnd <= OT_GRACE_MINUTES) return 0;
  var cap = capMinutes || JP_OT_CAP_MINUTES;
  if (SHIFT_OT_CAP_MINUTES_OVERRIDE.hasOwnProperty(shiftOrEvent)) {
    cap = Math.min(cap, SHIFT_OT_CAP_MINUTES_OVERRIDE[shiftOrEvent]);
  }
  return Math.min(pastEnd - OT_GRACE_MINUTES, cap);
}

/**
 * Whether this employee can earn OT at all -- defaults to TRUE when the
 * column is blank/missing (matches the system's original behavior, before
 * this column existed, of everyone being OT-eligible), only FALSE when
 * explicitly set. Gates both groups: Japanese auto-computed OT and Thai
 * button-pressed OT alike, so a mistaken OUT OT press can't grant OT to
 * someone flagged ineligible either.
 *
 * Note this is a different lever from Employees.OTMaxMinutes (the per-
 * employee OT cap for Japanese) -- setting OTMaxMinutes to 0 does NOT
 * disable OT, it silently falls back to JP_OT_CAP_MINUTES instead (0 is
 * falsy in `capMinutes || JP_OT_CAP_MINUTES` below), which is exactly the
 * trap that prompted adding this column instead.
 */
function isOtEligible_(emp) {
  return emp.OTEligible !== false && emp.OTEligible !== 'FALSE';
}

/**
 * Thai (or any non-Japanese) OT, in 15-minute quarters, no cap. Only counted
 * when the employee explicitly pressed OUT OT -- a plain OUT never earns OT
 * even if they happened to leave late (e.g. just stayed chatting). Reaching a
 * 15-minute mark earns that quarter immediately, no need to go past it --
 * e.g. shift ends 17:00: clocking out anytime 17:00-17:14 earns 0 (the free
 * first 15 min), 17:15-17:29 earns 1 (17:15 exactly already counts), 17:30-
 * 17:44 earns 2, and so on. Note minutesPastShiftEnd_ rounds to the nearest
 * minute first, so e.g. 17:14:30-17:14:59 already rounds up to 15 and earns
 * the quarter a few seconds early -- same round-to-nearest-minute rule
 * computeJapaneseOtMinutes_ uses (via the same minutesPastShiftEnd_ helper).
 * isLate_ is NOT the same: it uses a hard full-minute-elapsed threshold
 * (>=60000ms), not round-to-nearest, so Late and OT do not necessarily trip
 * at the same instant near a boundary.
 */
function computeThaiOtQuarters_(shiftOrEvent, outTimestamp) {
  var pastEnd = minutesPastShiftEnd_(shiftOrEvent, outTimestamp);
  if (pastEnd === null || pastEnd < OT_QUARTER_MINUTES) return 0;
  return Math.floor(pastEnd / OT_QUARTER_MINUTES);
}

/**
 * Whether OT of ANY kind (Japanese auto-computed or Thai button-pressed)
 * can even be considered for this employee on this day -- shared by both
 * regimes so the rule lives in exactly one place: isOtEligible_(emp)'s own
 * column check, a genuinely-known `shift` (blank means no matching IN row
 * was found -- e.g. a stray OUT-only tap, or an overnight Special Shift,
 * which deliberately never resolves a same-day shift here, see
 * recordAttendance_'s own doc comment on that), and never an Event/Special
 * day (isNoLateNoOtShift_). Extracted after this exact formula drifted
 * across four separate copies (three call sites' own eligibility variable,
 * plus resolveThaiOt_ below) during a round of fixes to the Thai OT
 * flag/amount decoupling -- see that function's own doc comment.
 */
function otEligibleForDay_(emp, shift) {
  return isOtEligible_(emp) && !!shift && !isNoLateNoOtShift_(shift);
}

/**
 * Shared by every write path that can record a Thai OUT (recordAttendance_,
 * recordOfflineSyncedAttendance_, recordBackdatedAttendance_) -- one place
 * for the OT flag/amount decoupling, after three near-identical copies of
 * this logic drifted apart (two of them missing the Event/Special
 * exemption the third had, a real regression found by code review).
 *
 * Returns { ot, otQuarters }. `ot` (the flag) and `otQuarters` (the paid
 * amount) are DELIBERATELY decoupled: `ot` reflects only "was OUT OT
 * actually pressed, by someone eligible, with a genuinely-known shift, on a
 * day that isn't Event/Special" (see otEligibleForDay_) -- never the
 * currently-computed quarters. A real incident: an employee's Shift was
 * KNOWN but WRONG at the moment they pressed OUT OT (e.g. picked 8:00-17:00
 * by mistake, really 7:00-16:00), so the quarters computed against the
 * WRONG shift came out to 0/near-0 -- if the flag had also been forced
 * false right there, correcting the Shift afterward and running Recompute
 * could never recover it, since Recompute's own Thai branch only ever
 * revisits a row that's already OT=TRUE (see its own wasOt comment).
 * Keeping the flag TRUE regardless of quarters keeps that recovery path
 * open -- otQuarters can sit at 0 in the meantime (genuinely 0 real paid
 * minutes until the Shift is fixed), but the flag itself is never silently
 * lost.
 *
 * This does NOT apply when `shift` is blank/unknown entirely (as opposed to
 * known-but-wrong) -- otEligibleForDay_ requires a truthy shift, so a stray
 * OUT-only tap or an overnight Special Shift with no same-day IN still
 * correctly gets OT=FALSE here, same as before this decoupling existed;
 * there's nothing to "recover" later for a day whose shift was never known
 * at all, and Recompute's shiftByEmployeeDay would never populate that key
 * either.
 *
 * `otRequested`: the raw "did they press/confirm OUT OT" input (the live
 * Kiosk's `ot` param, or the admin's Yes/No answer for a backdated entry).
 * `emp`: the Employees row. `shift`: that day's shift string (blank if
 * unknown).
 */
function resolveThaiOt_(emp, otRequested, shift, outTimestamp) {
  var eligible = otEligibleForDay_(emp, shift);
  var ot = eligible && !!otRequested;
  var otQuarters = ot ? computeThaiOtQuarters_(shift, outTimestamp) : 0;
  return { ot: ot, otQuarters: otQuarters };
}

/**
 * Kiosk mode: a shared tablet (not logged in as any one employee) checks
 * someone in/out by their personal 4-digit KioskPIN, typed on a keypad.
 * The employee picks Check In or Check Out explicitly, so there's no
 * auto-toggle guessing. Authorized by apiKey only, same as every other action.
 */
function handleKioskCheckin_(params) {
  if (!checkApiKey_(params.apiKey)) return fail_('unauthorized', 'Invalid API key');
  if (!params.pin) return fail_('bad_request', 'pin is required');
  if (params.type !== 'IN' && params.type !== 'OUT') return fail_('bad_request', 'type must be IN or OUT');

  var found = findEmployeeByKioskPin_(params.pin);
  if (!found) return fail_('not_found', 'Code not recognized');

  return recordAttendance_(found.row.EmployeeID, 'KioskPIN', params.pin, params.type, params.ot === 'true', params.branch, params.shift, params.specialShiftSpansNextDay === 'true');
}

/**
 * Kiosk step 1 of 2: looks up whose PIN this is -- name only, nothing is
 * recorded -- so the kiosk can show "Hi, <name>" and let them pick IN/OUT/OUT
 * OT and confirm before handleKioskCheckin_ actually writes anything. Catches
 * a mistyped PIN before it gets attributed to the wrong person.
 */
function handleKioskLookupPin_(params) {
  if (!checkApiKey_(params.apiKey)) return fail_('unauthorized', 'Invalid API key');
  if (!params.pin) return fail_('bad_request', 'pin is required');

  var found = findEmployeeByKioskPin_(params.pin);
  if (!found) return fail_('not_found', 'Code not recognized');
  if (found.row.Active !== true && found.row.Active !== 'TRUE') {
    return fail_('inactive', 'Employee is not active');
  }

  // Reversed a deliberate earlier trade-off: this used to return no
  // onShift/onBreak at all, to avoid adding an AttendanceLog read to the
  // highest-frequency, most latency-sensitive path in the app
  // (KIOSK_TIMEOUT_MS is only 3000ms) just to label the Break button --
  // the app instead trusted its own on-device kiosk_break_state_v1 marker
  // (breakState.ts), kept correct by every successful
  // BREAK_START/BREAK_END/OUT. That marker turned out to have no way to
  // self-correct once wrong: a real incident (an employee's BREAK_END
  // silently failed to ever reach the server -- see queueOffline's
  // BREAK_END branch in KioskScreen.tsx) left it stuck "on break" for
  // hours with nothing to notice or fix it, since even a later ONLINE
  // lookup never checked the server's real state. currentShiftBreakState_
  // is the same call recordBreak_ already makes (bounded "recent log"
  // read, not a full-sheet scan), so the added cost here is the same one
  // other latency-sensitive Kiosk endpoints already pay successfully.
  //
  // onShift is exposed for the same reason, a second real incident: the
  // Kiosk's own "already checked in today" flag (used to decide whether to
  // show the Start Break button) used to live ONLY in that device's local
  // storage, with no server round trip at all -- an employee who checked
  // in on one tablet (e.g. one branch) and later tried to start a break on
  // a DIFFERENT tablet (a different branch, or just a different physical
  // unit) would never see the Break button, since the second tablet's own
  // local storage never knew about the first one's check-in. Piggybacking
  // on this same currentShiftBreakState_ call (already paid for above, no
  // extra Sheets read) fixes that the same way onBreak already got fixed:
  // real server state, self-healing on every online lookup instead of a
  // per-device marker with no way to catch up.
  var now = new Date();
  var log = getRecentAttendanceLog_(); // fetched once, shared below -- same cost-conscious reasoning as currentShiftBreakState_'s own call, just explicit here so isOnShiftToday_ doesn't pay for a second read
  var breakState = currentShiftBreakState_(found.row.EmployeeID, now, log);
  return ok_({
    name: found.row.Name,
    shifts: shiftChoicesFor_(found.row),
    onShift: breakState.onShift,
    // Used to also drive the Kiosk's background reconciliation clearing a
    // just-made IN selection (real incident, 2026-10-01, with the earlier
    // 48h-bounded onShift doing that job instead -- see git history) --
    // that whole mechanism was removed 2026-10-02 along with the
    // already_clocked_in write-path guard it existed to pre-empt (see
    // isOnShiftToday_'s own doc comment). onShiftToday's one remaining job
    // is keeping the Kiosk's local day-scoped "checked in today" marker
    // accurate (see client.ts's own comment on kioskLookupPin).
    onShiftToday: isOnShiftToday_(found.row.EmployeeID, now, log),
    onBreak: breakState.onBreak,
    breakStartedAt: breakState.onBreak && breakState.lastBreakTs ? breakState.lastBreakTs.toISOString() : null,
    // Added 2026-10-16 so the Kiosk can show "break time left today" the
    // moment someone looks themselves up, not just after confirming a
    // Start Break/Back from Break tap -- same figure, same scope (COMPLETED
    // rounds only, excludes whatever round might be open right now) as
    // kioskBreak's own totalMinutesUsedToday and kioskDirectory's per-
    // employee field, computed by the same sumCompletedBreakMinutesToday_
    // so all three can never disagree. Reuses `log`/`now` already fetched
    // above -- no extra Sheets read on this latency-sensitive path.
    totalMinutesUsedToday: sumCompletedBreakMinutesToday_(found.row.EmployeeID, startOfDay_(now), now, log)
  });
}

/**
 * Break (พัก) is punch-based (Start Break / Back from Break), recorded as
 * ordinary AttendanceLog rows with Type BREAK_START/BREAK_END -- visibility
 * only, deliberately never feeds Late/OT/duration (Late/OT/Duration columns
 * are left blank on these rows). Every existing Type-column consumer
 * (findTodayInLog_, findStintStartInLog_, findLogEntryForDate_,
 * getEmployeeIdsWithTypeOnDate_, recomputeLateAndOt_, Report.gs's
 * sumMonthTotals_/dashboard readers) filters
 * on exact Type equality against 'IN'/'OUT', so these new Type values are
 * inert to all of them without any further changes there.
 */

// How far back currentShiftBreakState_ will look for the IN that opened the
// current shift -- generous enough to cover any real overnight shift
// (including a Special Shift's worst case, IN just after midnight with a
// picked end of "Tomorrow" just before midnight again, close to 48h) without
// reaching back far enough to resurrect a genuinely forgotten, days-old OUT
// as if the employee were still clocked in today (that's Fill Missed
// Punches' job, not this function's).
var MAX_SHIFT_LOOKBACK_HOURS = 48;

/**
 * Figures out whether an employee is currently clocked in and/or on break,
 * by scanning rows for them since their most recent IN within
 * MAX_SHIFT_LOOKBACK_HOURS (see bulkShiftBreakState_, which this is now a
 * thin 1-employee wrapper over -- deliberately NOT day-bounded like
 * findTodayInLog_/findStintStartInLog_, which every OTHER caller correctly
 * wants for day-specific reporting). Shared by handleKioskLookupPin_ (so the kiosk
 * knows which buttons to show -- including reconciling a stale on-device
 * marker against server truth on every live lookup) and
 * recordBreak_/recordOfflineSyncedBreak_ (to validate a BREAK_START/
 * BREAK_END request). Pass a pre-fetched `log` (see getRecentAttendanceLog_)
 * to avoid re-reading the sheet.
 *
 * Using "today's IN only" here used to make a break or shift genuinely still
 * open past midnight (a real overnight shift, or a Special Shift spanning
 * into "Tomorrow") invisible the moment the calendar day rolled over --
 * `recordBreak_` would wrongly reject a legitimate BREAK_START just after
 * midnight as not_clocked_in, and (the incident this was fixed for)
 * handleKioskLookupPin_ could never detect and self-heal a break that had
 * been silently left open since the day before.
 *
 * `now` doubles as "as of what moment" -- for the live path it's the actual
 * current time, but the offline-sync path passes the queued tap's own
 * (possibly backdated) timestamp instead, so only rows up to and including
 * `now` are considered. Without this bound, a break/OUT row that already
 * synced out of real-time order (offline queue has no ordering guarantee)
 * could make an earlier-timestamped queued tap look like it happened after
 * an OUT/break that, on the device, hadn't happened yet.
 */
function currentShiftBreakState_(employeeId, now, log) {
  log = log || getRecentAttendanceLog_();
  // Single source of truth for the onShift/onBreak derivation is
  // bulkShiftBreakState_ -- this is a thin wrapper over the 1-employee
  // case of that same function, not a second independent implementation,
  // specifically so the two can never drift apart the way near-identical
  // copies have before in this codebase (see bulkShiftBreakState_'s own
  // doc comment). Returns the same shape this function always has.
  var state = bulkShiftBreakState_([employeeId], now, log)[String(employeeId)];
  if (!state.todayIn) return { onShift: false, onBreak: false, todayIn: null, lastBreakTs: null };
  return {
    onShift: state.onShift,
    onBreak: state.onBreak,
    todayIn: state.todayIn,
    // Timestamp of the most recent BREAK_START/BREAK_END event found (null
    // if none today) -- when onBreak is true this IS the open session's own
    // BREAK_START timestamp, which recordBreak_/recordOfflineSyncedBreak_
    // need to compute how long that session lasted once it ends.
    lastBreakTs: state.lastBreakTs
  };
}

/**
 * Same answer as currentShiftBreakState_, for every one of `employeeIds` at
 * once, in ONE pass over `log.rows` instead of one O(rows) scan per
 * employee -- calling currentShiftBreakState_ in a loop for the whole
 * active roster would be O(rows * employees), too slow for
 * handleKioskDirectory_, which needs this for everyone on every refresh.
 * currentShiftBreakState_ is ALSO just a thin 1-employee wrapper around
 * this function now (see its own comment) -- this is the single
 * implementation of the "most recent IN, then OUT/Break after it" rule,
 * not two that could drift apart. Returns { [employeeId]: { onShift,
 * onBreak, breakStartedAt, todayIn, lastBreakTs } } -- breakStartedAt is
 * already ISO-stringified (ready to send to the app); todayIn
 * ({timestamp, shift} or null) and lastBreakTs (raw Date or null) are the
 * same shapes currentShiftBreakState_'s own fields always were.
 *
 * Real incident this exists to fix (2026-10-05): a cross-branch employee
 * (checked IN at one branch, walks to another to take a break) wouldn't
 * see Start Break on the second branch's Kiosk until a LIVE lookup
 * succeeded -- fine when online, but on bad internet that live call could
 * be slow enough that the employee gave up and tried an unintended
 * workaround (re-tapping IN). Folding this into the directory
 * (handleKioskDirectory_), which every Kiosk already refreshes every 30s
 * regardless of which branch it's at, means any device already has a
 * reasonably fresh (<=30s old) picture of EVERY active employee's current
 * onShift/onBreak state before they ever walk up to it -- the local-hit
 * lookup (tryLocalLookup, KioskScreen.tsx) can show the right button
 * immediately from that cache, no live round-trip needed at the moment of
 * lookup at all. The existing live reconciliation on every lookup is left
 * completely unchanged -- this only improves the STARTING value a local
 * hit shows while that (still authoritative) correction is in flight.
 *
 * Same accepted bound as sumCompletedBreakMinutesToday_ above (and as this
 * function's single-employee predecessor always had): `log` is capped at
 * RECENT_LOG_ROWS (1000) rows ACROSS EVERY EMPLOYEE, so on an implausibly
 * high-volume 48h window (1000+ combined punches org-wide) a genuinely-open
 * shift's IN could theoretically scroll out of the window before 48h
 * elapses, wrongly reading as not on shift. Not fixed here for the same
 * reason: an unbounded read would defeat the point of RECENT_LOG_ROWS on
 * this latency-sensitive path (now paid on every 30s directory refresh,
 * not just a single lookup), and this org's actual punch volume is nowhere
 * near 1000 rows in any 48h span.
 */
function bulkShiftBreakState_(employeeIds, now, log) {
  var idCol = log.headers.indexOf('EmployeeID');
  var tsCol = log.headers.indexOf('Timestamp');
  var typeCol = log.headers.indexOf('Type');
  var shiftCol = log.headers.indexOf('Shift');
  var earliestAllowed = now.getTime() - MAX_SHIFT_LOOKBACK_HOURS * 60 * 60 * 1000;

  var idSet = {};
  employeeIds.forEach(function (id) { idSet[String(id)] = true; });

  // Pass 1: each employee's own most recent IN within MAX_SHIFT_LOOKBACK_HOURS
  // -- batched across everyone in idSet in one scan instead of one call (and
  // one scan) per employee. Also captures that winning row's own Shift, for
  // this function's own todayIn.shift field below.
  var mostRecentInTs = {};
  var mostRecentInShift = {};
  for (var i = 0; i < log.rows.length; i++) {
    var empId = String(log.rows[i][idCol]);
    if (!idSet[empId]) continue;
    if (log.rows[i][typeCol] !== 'IN') continue;
    var ts = new Date(log.rows[i][tsCol]).getTime();
    if (ts > now.getTime() || ts < earliestAllowed) continue;
    if (!(empId in mostRecentInTs) || ts > mostRecentInTs[empId]) {
      mostRecentInTs[empId] = ts;
      mostRecentInShift[empId] = shiftCol !== -1 ? String(log.rows[i][shiftCol] || '') : '';
    }
  }

  // Pass 2: same "anything after that IN" scan currentShiftBreakState_
  // used to do per-employee, batched the same way.
  var clockedOut = {};
  var lastBreakType = {};
  var lastBreakTs = {};
  for (var j = 0; j < log.rows.length; j++) {
    var empId2 = String(log.rows[j][idCol]);
    if (!(empId2 in mostRecentInTs)) continue;
    var ts2 = new Date(log.rows[j][tsCol]).getTime();
    if (ts2 <= mostRecentInTs[empId2] || ts2 > now.getTime()) continue;
    var rowType = log.rows[j][typeCol];
    if (rowType === 'OUT') {
      clockedOut[empId2] = true;
    } else if (rowType === 'BREAK_START' || rowType === 'BREAK_END') {
      if (!(empId2 in lastBreakTs) || ts2 > lastBreakTs[empId2]) {
        lastBreakTs[empId2] = ts2;
        lastBreakType[empId2] = rowType;
      }
    }
  }

  var result = {};
  employeeIds.forEach(function (id) {
    var key = String(id);
    var hasIn = key in mostRecentInTs;
    var onShift = hasIn && !clockedOut[key];
    var onBreak = onShift && lastBreakType[key] === 'BREAK_START';
    var lastBreakTsDate = (key in lastBreakTs) ? new Date(lastBreakTs[key]) : null;
    result[key] = {
      onShift: onShift,
      onBreak: onBreak,
      breakStartedAt: onBreak ? lastBreakTsDate.toISOString() : null,
      todayIn: hasIn ? { timestamp: new Date(mostRecentInTs[key]), shift: mostRecentInShift[key] } : null,
      lastBreakTs: lastBreakTsDate
    };
  });
  return result;
}

/**
 * Like currentShiftBreakState_, but bounded to TODAY's own MOST RECENT IN
 * only (via findTodayInLog_), not the 48h MAX_SHIFT_LOOKBACK_HOURS window.
 * Deliberately most-recent, NOT findStintStartInLog_'s earliest-wins (even
 * though both are "today-bounded") -- this function answers "is this
 * employee on shift RIGHT NOW," which needs whichever IN opened the
 * employee's CURRENT stint, same reasoning as bulkShiftBreakState_'s own
 * 48h version (what currentShiftBreakState_ is built on). An employee who
 * clocks OUT and back IN again the same day
 * (an explicitly anticipated pattern -- see DAILY_BREAK_BUDGET_MINUTES'
 * own comment) is genuinely on shift again after that second IN; pairing
 * against the EARLIEST IN instead would find the OUT between the two
 * stints and wrongly report them as not on shift. (findStintStartInLog_'s
 * earliest-wins tie-break is for a different job entirely -- pairing an
 * OUT with "today's IN" for DurationMinutes/OT math, see its own doc
 * comment -- not for this "on shift right now" question.)
 *
 * Used to be ALSO the thing recordAttendance_/
 * recordOfflineSyncedAttendance_'s IN branches called to reject a fresh IN
 * as "already on shift" -- removed 2026-10-02 (a mis-tapped IN instead of
 * OUT at day's end used to be silently rejected with no trace, see
 * offlineQueue.ts's own history; now it's just recorded as an extra row,
 * same as any other tap, and Fill Missed Punches/Fix Mis-tapped IN After
 * 16:00 already handle cleaning up whatever that extra row implies). Its
 * one remaining caller is handleKioskLookupPin_'s onShiftToday field, which
 * exists purely so the Kiosk's local "checked in today" marker
 * (setLocalCheckedInToday/clearLocalCheckedInToday, see
 * applyServerBreakAndShiftState) stays accurately day-scoped -- see that
 * field's own comment in client.ts.
 * Deliberately a separate, narrower check from currentShiftBreakState_'s
 * own onShift: a real incident (2026-09-30,
 * 3 employees forgot to tap OUT the evening before) showed that gating a
 * fresh IN on the 48h-bounded onShift means a single forgotten OUT
 * permanently blocks that employee's IN the NEXT day too, with no
 * self-service way to recover. currentShiftBreakState_ itself must stay 48h-
 * bounded -- do not "fix" this by unifying the two windows -- the Kiosk's
 * button visibility and the Break validity checks genuinely need that wider
 * window to handle a real overnight/spans-next-day shift correctly; only
 * this same-day marker-accuracy use wants same-day-only.
 */
function isOnShiftToday_(employeeId, now, log) {
  log = log || getRecentAttendanceLog_();
  var todayIn = findTodayInLog_(employeeId, now, log);
  if (!todayIn) return false;

  var idCol = log.headers.indexOf('EmployeeID');
  var tsCol = log.headers.indexOf('Timestamp');
  var typeCol = log.headers.indexOf('Type');

  for (var i = 0; i < log.rows.length; i++) {
    if (String(log.rows[i][idCol]) !== String(employeeId)) continue;
    var ts = new Date(log.rows[i][tsCol]);
    if (ts.getTime() <= todayIn.timestamp.getTime()) continue;
    if (ts.getTime() > now.getTime()) continue;
    if (log.rows[i][typeCol] === 'OUT') return false;
  }
  return true;
}

// The employee picks one of these when starting a break -- purely
// informational (see BreakPlannedMinutes below), never compared against the
// actual elapsed time or used to flag/auto-end anything.
var VALID_BREAK_DURATIONS = [15, 30, 45, 60];

// Total real break minutes allowed per employee per day -- used ONLY for the
// "remaining" number shown back to the employee on Back from Break (see
// recordBreak_/recordOfflineSyncedBreak_ below); never affects Late/OT/
// absent, and is completely independent of whichever VALID_BREAK_DURATIONS
// value was picked at Start Break (that pick stays purely informational).
var DAILY_BREAK_BUDGET_MINUTES = 60;

// Employees have to physically walk to/from the shared Kiosk to tap Start
// Break/Back from Break, which eats into their actual rest -- this many
// minutes are discounted off EVERY complete break round (one BREAK_START ->
// BREAK_END pair) before it counts against DAILY_BREAK_BUDGET_MINUTES, as a
// deliberate policy decision (2026-10-05, lowered from 4 to 3 on 2026-10-16)
// to not penalize that walking time. See discountedBreakMinutes_ for where
// this is actually applied -- NEVER in aggregateMonthLogs_/
// aggregateYearSummary_ (Report.gs)'s "Break (min)" column, which stays the
// true, undiscounted elapsed time on purpose (a real payroll/audit figure,
// not a budget-consumption one). Mirrored client-side (KioskScreen.tsx's
// own BREAK_WALK_DISCOUNT_MINUTES) -- keep both in sync if this ever changes
// again.
var BREAK_WALK_DISCOUNT_MINUTES = 3;

/**
 * Applies BREAK_WALK_DISCOUNT_MINUTES to one completed break round's real
 * elapsed minutes, floored at 0 (a round shorter than the discount itself
 * -- an accidental near-instant Start/Back tap -- must never go negative
 * and silently reduce the day's running total). Shared by every DAILY_
 * BREAK_BUDGET_MINUTES consumer that needs to agree with the Kiosk's own
 * number (sumCompletedBreakMinutesToday_/recordBreak_/
 * recordOfflineSyncedBreak_ here, and handleDashboardDaily_'s own pairing
 * in Report.gs) -- deliberately NOT used by the Report tab's own break
 * pairing (aggregateMonthLogs_/aggregateYearSummary_), which reports the
 * real, undiscounted figure instead. One function so the discount can
 * never drift between these call sites the way near-identical copies have
 * before in this codebase.
 */
function discountedBreakMinutes_(rawMinutes) {
  return Math.max(0, rawMinutes - BREAK_WALK_DISCOUNT_MINUTES);
}

/** Midnight (00:00:00) of the same calendar day as `date`, local time. */
function startOfDay_(date) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate(), 0, 0, 0);
}

/**
 * Sums every COMPLETE BREAK_START->BREAK_END pair's DISCOUNTED minutes (see
 * discountedBreakMinutes_ -- real elapsed time minus
 * BREAK_WALK_DISCOUNT_MINUTES per pair, floored at 0) for one employee
 * within (sinceTs, now] -- used to compute how much of
 * DAILY_BREAK_BUDGET_MINUTES is left after a break ends. `now` here is
 * always strictly after the just-appended BREAK_END's own timestamp would
 * be (callers run this BEFORE appending that row), so an open/unmatched
 * trailing BREAK_START (the just-ending session itself, or a still-earlier
 * forgotten one) naturally contributes nothing -- callers add the
 * just-ending session's own duration separately.
 *
 * `sinceTs` should be startOfDay_(now) (midnight), NOT state.todayIn.timestamp
 * -- DAILY_BREAK_BUDGET_MINUTES is a whole-CALENDAR-DAY budget, and an
 * employee can clock OUT and back IN again the same day (state.todayIn comes
 * from currentShiftBreakState_/bulkShiftBreakState_, which always return the
 * LATEST IN within the 48h window); scoping from todayIn would silently
 * drop break minutes taken during an earlier stint that same day.
 *
 * Known accepted bound: `log` comes from getRecentAttendanceLog_, capped at
 * RECENT_LOG_ROWS (1000) most recent rows ACROSS EVERY EMPLOYEE, not just
 * this one -- on an implausibly high-volume day (1000+ combined punches
 * before this employee's second same-day break ends) an early-morning pair
 * from their first stint could theoretically scroll out of that window,
 * under-counting priorMinutes and over-stating remainingMinutes. Not
 * fixed here: reaching further back would mean an unbounded/full-sheet read
 * on this latency-sensitive live check-in path (KIOSK_TIMEOUT_MS), which is
 * exactly what RECENT_LOG_ROWS exists to avoid -- and at this org's actual
 * staff size, a single day's combined event count is nowhere near 1000.
 */
function sumCompletedBreakMinutesToday_(employeeId, sinceTs, now, log) {
  // Single source of truth is bulkCompletedBreakMinutesToday_ -- this is a
  // thin wrapper over the 1-employee case, same reasoning/pattern as
  // currentShiftBreakState_'s own relationship to bulkShiftBreakState_
  // above (never two independent pairing implementations that could drift
  // apart from each other).
  return bulkCompletedBreakMinutesToday_([employeeId], sinceTs, now, log)[String(employeeId)];
}

/**
 * Same answer as sumCompletedBreakMinutesToday_, for every one of
 * `employeeIds` at once, in ONE pass over `log.rows` instead of one O(rows)
 * scan per employee -- added for handleKioskDirectory_, which needs this
 * for the whole active roster on every ~30s refresh (calling
 * sumCompletedBreakMinutesToday_ in a loop there would be
 * O(rows * employees), the same reasoning bulkShiftBreakState_ was added
 * for above). Returns { [employeeId]: totalMinutes }.
 *
 * Real gap this exists to close (2026-10-14): breakMinutesCache.ts on the
 * Kiosk app keeps its offline-estimate running total PER DEVICE (never
 * synced across tablets), so an employee who already used break minutes at
 * one branch, then takes a break at a DIFFERENT branch's tablet while THAT
 * device has no connection, saw an estimate that ignored the first
 * branch's usage entirely -- started counting from 0 instead of picking up
 * where the first branch left off. Sending this total through the
 * directory (which every Kiosk already refreshes every ~30s regardless of
 * branch, same mechanism as onShift/onBreak/breakStartedAt just above)
 * gives any device a recent cross-branch baseline to seed its own local
 * estimate from the moment it looks that PIN up, instead of a bare 0.
 */
function bulkCompletedBreakMinutesToday_(employeeIds, sinceTs, now, log) {
  var idCol = log.headers.indexOf('EmployeeID');
  var tsCol = log.headers.indexOf('Timestamp');
  var typeCol = log.headers.indexOf('Type');

  var idSet = {};
  employeeIds.forEach(function (id) { idSet[String(id)] = true; });

  // One pass, bucketing each employee's own BREAK_START/BREAK_END events
  // within (sinceTs, now] -- same batching shape as bulkShiftBreakState_'s
  // own passes above.
  var eventsByEmployee = {};
  for (var i = 0; i < log.rows.length; i++) {
    var empId = String(log.rows[i][idCol]);
    if (!idSet[empId]) continue;
    var rowType = log.rows[i][typeCol];
    if (rowType !== 'BREAK_START' && rowType !== 'BREAK_END') continue;
    var ts = new Date(log.rows[i][tsCol]);
    if (ts.getTime() <= sinceTs.getTime() || ts.getTime() > now.getTime()) continue;
    if (!eventsByEmployee[empId]) eventsByEmployee[empId] = [];
    eventsByEmployee[empId].push({ ts: ts, type: rowType });
  }

  var result = {};
  employeeIds.forEach(function (id) {
    var key = String(id);
    var events = eventsByEmployee[key] || [];
    events.sort(function (a, b) { return a.ts.getTime() - b.ts.getTime(); });
    var totalMinutes = 0;
    var openStart = null;
    for (var j = 0; j < events.length; j++) {
      if (events[j].type === 'BREAK_START') {
        openStart = events[j].ts;
      } else if (openStart) {
        totalMinutes += discountedBreakMinutes_(Math.round((events[j].ts.getTime() - openStart.getTime()) / 60000));
        openStart = null;
      }
    }
    result[key] = totalMinutes;
  });
  return result;
}

/**
 * Records a Start Break / Back from Break tap from the live Kiosk. Requires
 * the employee to already be clocked in (a real IN today, no OUT since) and
 * enforces alternating BREAK_START/BREAK_END -- see currentShiftBreakState_.
 * durationMinutes is required for BREAK_START (one of VALID_BREAK_DURATIONS
 * -- the employee's own pick of how long they intend to be gone) and ignored
 * for BREAK_END.
 */
function handleKioskBreak_(params) {
  if (!checkApiKey_(params.apiKey)) return fail_('unauthorized', 'Invalid API key');
  if (!params.pin) return fail_('bad_request', 'pin is required');
  if (params.type !== 'BREAK_START' && params.type !== 'BREAK_END') return fail_('bad_request', 'type must be BREAK_START or BREAK_END');

  var durationMinutes = null;
  if (params.type === 'BREAK_START') {
    durationMinutes = Number(params.durationMinutes);
    if (VALID_BREAK_DURATIONS.indexOf(durationMinutes) === -1) {
      return fail_('bad_request', 'durationMinutes must be one of ' + VALID_BREAK_DURATIONS.join(', '));
    }
  }

  var found = findEmployeeByKioskPin_(params.pin);
  if (!found) return fail_('not_found', 'Code not recognized');
  if (found.row.Active !== true && found.row.Active !== 'TRUE') {
    return fail_('inactive', 'Employee is not active');
  }

  return recordBreak_(found.row.EmployeeID, params.type, durationMinutes);
}

/**
 * Shared duplicate-tap guard for every AttendanceLog writer (recordBreak_,
 * recordOfflineSyncedBreak_, recordAttendance_, recordOfflineSyncedAttendance_)
 * -- true if lastLog exists and referenceTime lands within DUPLICATE_GUARD_MS
 * of its own Timestamp, EITHER direction.
 *
 * Checked both directions (not just "referenceTime after lastLog.Timestamp",
 * which is all this originally checked) because of a real incident: the
 * live path and the offline-sync path can both end up writing the SAME
 * physical tap as two separate rows -- the live request actually succeeds
 * server-side, but the client's own KIOSK_TIMEOUT_MS fires first (response
 * lost/slow), so the app treats it as failed and ALSO queues the same tap
 * offline as its zero-data-loss safety net (see queueOffline in
 * KioskScreen.tsx). The offline row's Timestamp is the ORIGINAL on-device
 * moment of the tap, which can end up a second or two EARLIER than the
 * already-written live row's own Timestamp (server-side processing time) --
 * a one-directional check never catches that ordering, so both rows
 * survived as if they were two genuine, unrelated taps. Comparing the
 * absolute difference instead closes that gap. For the live path,
 * referenceTime is always "now" (see recordAttendance_/recordBreak_),
 * which is normally after any already-recorded past row, so this is a
 * no-op there in the common case -- with one narrow exception: an Event
 * day's IN row has its stored Timestamp forced to the shift's own official
 * start time (eventShiftOverrideTimestamp_), which can be LATER than the
 * real moment it was tapped if the employee arrived early. A second,
 * genuinely different live tap for that employee landing within
 * DUPLICATE_GUARD_MS of real time around that forced timestamp (in
 * practice: within ~60 real seconds of the Event's own scheduled
 * start/end) would now also get caught by this guard, where the old
 * one-directional check would have let it through. Accepted as a safe
 * trade-off -- a same-type tap that close together is exactly the kind of
 * accidental double-tap this guard exists to catch either way, and the
 * rejection is a soft "please wait a moment" retry, not data loss.
 *
 * `options.sameTypeOnly` + `options.type`: only match when lastLog.Type
 * equals `type` -- used by EVERY caller now (recordBreak_/
 * recordOfflineSyncedBreak_ always did; recordAttendance_/
 * recordOfflineSyncedAttendance_ switched to it 2026-10-15) so a state
 * transition to a DIFFERENT action right after the previous one -- a
 * BREAK_END right after its own BREAK_START, or an IN correcting a just-
 * mis-tapped OUT -- is never rejected as "duplicate" just for happening
 * close together; that's a deliberate correction, not an accidental
 * double-tap. Only two consecutive taps of the exact SAME type count as a
 * duplicate. Real incident this fixed for IN/OUT (previously used a since-
 * removed `ignoreTypes` option that excluded Break rows specifically but
 * still wrongly compared against any OTHER IN/OUT type): a mis-tapped OUT
 * immediately corrected with a real IN got silently rejected, the
 * employee's device then had the wrong local state, and the Break they
 * tapped right after failed too -- neither row ever reached AttendanceLog.
 * Genuine state conflicts (e.g. starting a break while already on one) are
 * caught separately by currentShiftBreakState_'s own already_on_break/
 * not_on_break checks, not by this guard.
 */
function isWithinDuplicateGuard_(lastLog, referenceTime, options) {
  if (!lastLog || !lastLog.Timestamp) return false;
  if (options.sameTypeOnly && lastLog.Type !== options.type) return false;
  var delta = Math.abs(referenceTime.getTime() - new Date(lastLog.Timestamp).getTime());
  return delta < DUPLICATE_GUARD_MS;
}

function recordBreak_(employeeId, type, durationMinutes) {
  var found = findEmployeeRow_(employeeId);
  if (!found) return fail_('not_found', 'Employee not found');
  var emp = found.row;

  var now = new Date(); // one instant for the whole request -- shared by the state check, the duplicate guard, and the row itself, same reasoning recordAttendance_ already follows
  var log = getRecentAttendanceLog_();
  var state = currentShiftBreakState_(employeeId, now, log);
  // Message says just "Not clocked in" (not "...today") since state.todayIn
  // is now populated by a 48h lookback (MAX_SHIFT_LOOKBACK_HOURS), not a
  // same-day check -- see currentShiftBreakState_'s doc comment.
  if (!state.todayIn) return fail_('not_clocked_in', 'Not clocked in');
  // Same "not just today" wording fix as the not_clocked_in message above.
  if (!state.onShift) return fail_('already_clocked_out', 'Already clocked out');
  if (type === 'BREAK_START' && state.onBreak) return fail_('already_on_break', 'Already on break');
  if (type === 'BREAK_END' && !state.onBreak) return fail_('not_on_break', 'Not currently on break');

  var lastLog = findLastLogForEmployee_(employeeId, log);
  if (isWithinDuplicateGuard_(lastLog, now, { sameTypeOnly: true, type: type })) {
    return fail_('duplicate', 'Already recorded, please wait a moment before scanning again');
  }

  // Computed BEFORE appendRow_ below (from the `log` snapshot already read,
  // which doesn't include the row about to be written) -- see
  // sumCompletedBreakMinutesToday_'s own doc comment for why that's exactly
  // right: it naturally excludes the just-ending session (no BREAK_END row
  // for it yet), so its own duration is added on separately here.
  var remainingMinutes, totalMinutesUsedToday;
  if (type === 'BREAK_END') {
    var priorMinutes = sumCompletedBreakMinutesToday_(employeeId, startOfDay_(now), now, log);
    // discountedBreakMinutes_ applied to THIS round too -- see its own doc
    // comment (BREAK_WALK_DISCOUNT_MINUTES). Walking time off every
    // completed round, not just prior ones, so a single-break day gets the
    // same treatment as a multi-break one.
    var thisSessionMinutes = discountedBreakMinutes_(Math.round((now.getTime() - state.lastBreakTs.getTime()) / 60000));
    totalMinutesUsedToday = priorMinutes + thisSessionMinutes;
    // Sent alongside remainingMinutes (not just derived client-side as
    // 60-remainingMinutes) because remainingMinutes is clamped at 0 -- if
    // actual usage ever exceeds the budget, "60 - remainingMinutes" would
    // silently lie about the true total. The app uses this total (already
    // net of BREAK_WALK_DISCOUNT_MINUTES, not the raw elapsed figure -- see
    // discountedBreakMinutes_) both as the authoritative baseline to correct
    // its own offline running estimate against once a sync actually
    // succeeds (see breakMinutesCache.ts), and (2026-10-14) to compute how
    // many minutes OVER budget the employee is, since this unclamped total
    // is the only place that figure can come from -- remainingMinutes alone
    // can't distinguish "exactly at budget" from "over budget" once both
    // clamp to 0. The app's own offline estimate mirrors
    // BREAK_WALK_DISCOUNT_MINUTES client-side too (KioskScreen.tsx), so it
    // agrees with this total even before a sync confirms it.
    remainingMinutes = Math.max(0, DAILY_BREAK_BUDGET_MINUTES - totalMinutesUsedToday);
  }

  // Same conditional-ensureColumns_ pattern as recordAttendance_'s own
  // PunchBranch/ShiftPicked columns -- only pays for the extra write the
  // first time this sheet has ever seen a BreakPlannedMinutes value.
  var appendHeaders = log.headers;
  if (log.headers.indexOf('BreakPlannedMinutes') === -1) {
    ensureColumns_('AttendanceLog', ['BreakPlannedMinutes']);
    appendHeaders = null; // log.rows/headers were read before this column existed -- let appendRow_ re-read headers fresh
  }

  appendRow_('AttendanceLog', {
    Timestamp: now,
    EmployeeID: emp.EmployeeID,
    Name: emp.Name,
    Department: emp.Department,
    Type: type,
    Method: 'KioskPIN',
    RawScanValue: '',
    BreakPlannedMinutes: type === 'BREAK_START' ? durationMinutes : ''
  }, appendHeaders);

  return ok_({
    type: type,
    timestamp: now.toISOString(),
    name: emp.Name,
    durationMinutes: type === 'BREAK_START' ? durationMinutes : undefined,
    remainingMinutes: remainingMinutes,
    totalMinutesUsedToday: totalMinutesUsedToday
  });
}

/**
 * Full PIN->Name directory of active employees, for the kiosk app to cache
 * on-device so PIN lookup keeps working even with zero internet. Refreshed
 * by the app whenever it does have a connection (see the app's
 * employeeDirectory util) -- adding/renaming/deactivating someone just
 * takes effect on the next refresh, no app rebuild involved.
 *
 * Also carries each employee's onShift/onBreak/breakStartedAt (see
 * bulkShiftBreakState_, added 2026-10-05 for the cross-branch Start Break
 * delay -- its own doc comment has the full incident) and
 * totalMinutesUsedToday (see bulkCompletedBreakMinutesToday_, added
 * 2026-10-14 for the cross-branch break-minutes estimate gap) -- all
 * computed for EVERYONE in the same two bounded-log passes here,
 * piggybacking on this same already-every-30s-refreshed call rather than a
 * separate endpoint/poll, so there's no new request volume added, just a
 * bit more per-call work and a slightly bigger response.
 */
function handleKioskDirectory_(params) {
  if (!checkApiKey_(params.apiKey)) return fail_('unauthorized', 'Invalid API key');

  var activeEmployees = getAllEmployees_().filter(function (emp) { return isTrue_(emp.Active) && emp.KioskPIN; });
  var now = new Date();
  var log = getRecentAttendanceLog_();
  var employeeIds = activeEmployees.map(function (emp) { return emp.EmployeeID; });
  var statusByEmployeeId = bulkShiftBreakState_(employeeIds, now, log);
  // startOfDay_(now), not todayIn -- same DAILY_BREAK_BUDGET_MINUTES-is-a-
  // whole-calendar-day reasoning sumCompletedBreakMinutesToday_'s own doc
  // comment explains (an employee can clock OUT and back IN the same day).
  var completedBreakMinutesByEmployeeId = bulkCompletedBreakMinutesToday_(employeeIds, startOfDay_(now), now, log);

  var employees = activeEmployees.map(function (emp) {
    var status = statusByEmployeeId[String(emp.EmployeeID)];
    return {
      pin: pad4_(emp.KioskPIN),
      name: emp.Name,
      shifts: shiftChoicesFor_(emp),
      onShift: status.onShift,
      onBreak: status.onBreak,
      breakStartedAt: status.breakStartedAt,
      // Deliberately excludes any CURRENTLY OPEN break round's own elapsed-
      // so-far minutes -- same scope as sumCompletedBreakMinutesToday_
      // always had (only complete pairs), matching what the app's own
      // breakMinutesCache.ts needs: a baseline to add a NEW round's own
      // minutes on top of, not a live-ticking number.
      totalMinutesUsedToday: completedBreakMinutesByEmployeeId[String(emp.EmployeeID)]
    };
  });

  return ok_({ employees: employees });
}

/**
 * Syncs one kiosk check-in/out that was queued locally while the tablet had
 * no connection. See recordOfflineSyncedAttendance_ for the idempotency
 * (clientId) and backdated-timestamp handling.
 */
function handleKioskSyncOffline_(params) {
  if (!checkApiKey_(params.apiKey)) return fail_('unauthorized', 'Invalid API key');
  if (!params.pin) return fail_('bad_request', 'pin is required');
  var isBreakType = params.type === 'BREAK_START' || params.type === 'BREAK_END';
  if (params.type !== 'IN' && params.type !== 'OUT' && !isBreakType) {
    return fail_('bad_request', 'type must be IN, OUT, BREAK_START, or BREAK_END');
  }
  if (!params.clientId) return fail_('bad_request', 'clientId is required');
  if (!params.timestamp) return fail_('bad_request', 'timestamp is required');

  var breakDurationMinutes = null;
  if (params.type === 'BREAK_START') {
    breakDurationMinutes = Number(params.durationMinutes);
    if (VALID_BREAK_DURATIONS.indexOf(breakDurationMinutes) === -1) {
      return fail_('bad_request', 'durationMinutes must be one of ' + VALID_BREAK_DURATIONS.join(', '));
    }
  }

  var found = findEmployeeByKioskPin_(params.pin);
  if (!found) return fail_('not_found', 'Code not recognized');
  if (found.row.Active !== true && found.row.Active !== 'TRUE') {
    return fail_('inactive', 'Employee is not active');
  }

  var timestamp = new Date(params.timestamp);
  if (isNaN(timestamp.getTime())) return fail_('bad_request', 'timestamp did not parse');

  if (isBreakType) {
    var breakResult = recordOfflineSyncedBreak_(found.row.EmployeeID, params.type, timestamp, params.clientId, breakDurationMinutes);
    if (breakResult.error) return fail_(breakResult.error, breakResult.message);
    if (breakResult.duplicate) return fail_('duplicate', 'Already recorded around this time, skipped as a duplicate');
    return ok_(breakResult);
  }

  var result = recordOfflineSyncedAttendance_(
    found.row.EmployeeID, params.type, timestamp, params.ot === 'true', params.clientId, params.branch, params.shift,
    params.specialShiftSpansNextDay === 'true'
  );
  if (result.error) return fail_(result.error, result.message);
  if (result.duplicate) return fail_('duplicate', 'Already recorded around this time, skipped as a duplicate');
  return ok_(result);
}

/**
 * Which unit a given employee's OT is expressed in for the Kiosk's My
 * Schedule (minutes for Japanese, quarters for everyone else -- see
 * computeJapaneseOtMinutes_/resolveThaiOt_). Extracted 2026-10-07 after
 * review found this exact ternary copy-pasted into all three
 * buildMyAttendanceDays_ callers (handleKioskMyAttendance_,
 * handleKioskMyAttendanceBulk_, handleKioskScheduleSyncAll_) -- a future
 * change to this mapping (a new department category, a relabeled
 * "Japanese") now only needs to land in one place instead of three, which
 * could otherwise silently drift and disagree between My Schedule's three
 * different entry points.
 */
function otUnitForDepartment_(department) {
  return department === 'Japanese' ? 'minutes' : 'quarters';
}

/**
 * Whether a Schedule-sheet shift cell's text looks like a real clock-time
 * shift range (e.g. "8:00-17:00") as opposed to a label like "Sick Leave"/
 * "Holiday"/anything else non-time-based. Factored out of
 * buildMyAttendanceDays_ (2026-12-01, code review) since the same check was
 * duplicated verbatim across two of its branches -- a future change to what
 * counts as "looks like a real shift" (e.g. a 24-hour edge case) must only
 * ever need to change here, not risk updating one copy and missing the
 * other.
 */
function looksLikeScheduleLabel_(text) {
  return !!text && !/\d{1,2}:\d{2}/.test(text);
}

/**
 * Builds the { day, date, timeIn, timeOut, shift, note, late, ot, otMinutes,
 * otQuarters } list for one employee's one month, shared by
 * handleKioskMyAttendance_ (one month), handleKioskMyAttendanceBulk_ (many
 * months in one call), and handleKioskScheduleSyncAll_ (every active
 * employee's current month, no PIN). dayLogs and scheduledShiftsForMonth
 * are already scoped to the one employee (the EmployeeID-keyed lookup
 * already done by the caller).
 *
 * otMinutes/otQuarters added 2026-10-07 so the Kiosk's My Schedule can show
 * the actual OT amount per day, not just the `ot` boolean dot it used to --
 * only ONE of the two is ever nonzero for a given employee (Japanese
 * computes otMinutes, everyone else otQuarters -- see computeJapaneseOtMinutes_/
 * resolveThaiOt_), so the caller decides which one to surface based on
 * Department rather than this function picking for them. Always suppressed
 * the exact same way `ot` itself is in each branch below -- see the
 * real-IN branch's own comment for why that matters (a day with ot:false
 * must never carry a nonzero amount either).
 *
 * overBreak added 2026-10-08, same shape of feature -- whether this day's
 * REAL (undiscounted, same figure the Report tab shows -- never the live
 * Kiosk's discountedBreakMinutes_ estimate) break total exceeded
 * DAILY_BREAK_BUDGET_MINUTES. Deliberately computed ONCE, outside every
 * shift-type branch below, and NOT suppressed by isNoLateNoOt -- mirrors
 * sumMonthTotals_'s own identical check (Report.gs), whose comment there
 * explains why: unlike Late/OT (about official clock times, so Event/
 * Special days are exempt), a break is a real, independent tap that
 * happens no matter what the day was scheduled as, so an over-budget break
 * on an Event/Special day must still show here too.
 *
 * Applies the same "fill in only the missing side" Event-day rule as
 * writeMonthlyReportData_ (Report.gs) -- kept as two independent
 * implementations (different branch shapes: one if/else here vs. three
 * sequential if/continue there) rather than one shared helper, so if this
 * rule ever needs to change, update both.
 */
function buildMyAttendanceDays_(year, month, dayLogs, scheduledShiftsForMonth, tz) {
  var daysInMonth = new Date(year, month, 0).getDate();
  var days = [];
  for (var d = 1; d <= daysInMonth; d++) {
    var entry = dayLogs[d];
    var scheduled = scheduledShiftsForMonth[d];
    // Late/OT suppression (below, on a day WITH a real IN) uses the wider
    // isNoLateNoOtShift_ -- Special's own IN row already has late=false/
    // otMinutes=0 correctly written, but this stays defensive in case of a
    // relabel-after-the-fact, same reasoning as the Event case always had.
    var isNoLateNoOt = isNoLateNoOtShift_(scheduled);
    // See this function's own doc comment for why this is unconditional --
    // not inside the isNoLateNoOt check, and computed before any of the
    // shift-type branches below so every one of them (including the
    // no-real-punch Event-day branch) can carry the same value.
    var overBreak = !!(entry && entry.breakMinutes > DAILY_BREAK_BUDGET_MINUTES);
    // A day the Schedule sheet marks as a full day off (FULL_DAY_OFF_SHIFTS
    // -- Annual/Sick/Unpaid/Paid Special/Substitutional/Maternity Leave, or
    // Holiday) always shows that label on My Schedule here, even when a
    // real IN (or stray OUT-only/Break) row already exists for that day --
    // an employee who came in, then went home sick, and got that day
    // relabeled Leave by an admin afterward should see "Sick Leave" here,
    // not their own now-meaningless clock-in time (real feedback
    // 2026-12-03; whether they ever tapped OUT doesn't matter either way).
    // Checked BEFORE the real-IN branch just below, which is the one that
    // would otherwise win unconditionally -- deliberately NOT mirrored onto
    // Report.gs's writeMonthlyReportData_, which keeps showing the real
    // punch times regardless: that sheet is the admin's own audit trail of
    // what was actually tapped, and must never let a label quietly hide a
    // real recorded time. Days Worked itself needs no equivalent change --
    // sumMonthTotals_ already excludes any day in FULL_DAY_OFF_SHIFTS from
    // that count regardless of a real IN (see its own `entry.timeIn &&
    // FULL_DAY_OFF_SHIFTS.indexOf(...) === -1` check) -- this is display-only.
    // overBreak still rides along unchanged (not suppressed here) -- same
    // "a real break tap happened regardless of what the day was scheduled
    // as" reasoning this function already applies to the Event-day branch.
    if (FULL_DAY_OFF_SHIFTS.indexOf(scheduled) !== -1) {
      days.push({
        day: d,
        date: Utilities.formatDate(new Date(year, month - 1, d), tz, 'yyyy-MM-dd'),
        timeIn: '',
        timeOut: '',
        shift: scheduled,
        note: scheduled,
        late: false,
        ot: false,
        otMinutes: 0,
        otQuarters: 0,
        overBreak: overBreak
      });
      continue;
    }
    // Real IN required here, not just "an entry exists" -- a stray OUT-only
    // row (no matching IN) still produces a truthy dayLogs[d] with
    // timeIn: null and shift: '' (Shift is only ever written on the IN
    // row), and on an Event day that case must fall through to the isEventDay
    // branch below instead, same gating Report.gs's writeMonthlyReportData_
    // already uses (`!dayEntry || !dayEntry.timeIn`) -- otherwise this and
    // the Report sheet would show different things for the same employee/day.
    if (entry && entry.timeIn) {
      // A real IN with no real OUT yet (forgot to tap out) on an Event day
      // still gets the clean official end time shown here, same "fill in
      // only the missing side" rule writeMonthlyReportData_ (Report.gs)
      // applies -- previously this just left Time Out blank instead, the
      // one case that function's own Event branch (below) never even saw
      // since a real IN routes here instead of falling through to it.
      var missingOutOnEventDay = !entry.timeOut && isEventShift_(scheduled);
      var eventEndForIn = missingOutOnEventDay ? getShiftEndTime_(scheduled) : null;
      days.push({
        day: d,
        date: Utilities.formatDate(new Date(year, month - 1, d), tz, 'yyyy-MM-dd'),
        timeIn: Utilities.formatDate(entry.timeIn, tz, 'HH:mm'),
        timeOut: entry.timeOut
          ? Utilities.formatDate(entry.timeOut, tz, 'HH:mm')
          : eventEndForIn
            ? minutesToHHMM_(eventEndForIn.hour * 60 + eventEndForIn.minute)
            : '',
        shift: entry.shift || '',
        note: '',
        // isNoLateNoOt overrides a stale stored Late/OT the same way
        // sumMonthTotals_/handleDashboardDaily_ already do unconditionally
        // from the CURRENT schedule -- without this, a day relabeled Event
        // AFTER a late/OT punch would still show Late/OT to the employee
        // here until an admin remembers to run "Recompute Late/OT for One
        // Month".
        late: !!entry.late && !isNoLateNoOt,
        ot: !isNoLateNoOt && !!(entry.otMinutes || entry.otQuarters),
        // Suppressed the same way as `ot` just above (isNoLateNoOt), not
        // just copied raw -- otherwise a day showing ot:false here could
        // still carry a nonzero otMinutes/otQuarters left over from a stale
        // stored value, and the Kiosk's My Schedule would show an OT amount
        // on a day it's simultaneously telling the employee has none.
        otMinutes: isNoLateNoOt ? 0 : (entry.otMinutes || 0),
        otQuarters: isNoLateNoOt ? 0 : (entry.otQuarters || 0),
        overBreak: overBreak
      });
      continue;
    }

    // An Event day always shows as a clean, complete worked day whenever
    // there's no real IN to show -- whether nobody clocked at all, or only
    // a stray OUT landed that day with no matching IN -- same rule
    // sumMonthTotals_/the Report grid/handleDashboardDaily_ already apply;
    // without this the employee's own calendar would show this day blank
    // (or, for the stray-OUT case, the actual OUT time with a blank shift),
    // even though the whole point of an Event shift is that nobody's
    // expected to tap the kiosk for it.
    //
    // Deliberately isEventShift_ here, NOT isNoLateNoOt -- Special must
    // NEVER have this branch fabricate a synthetic Time Out. The END day of
    // an overnight Special Shift has no real IN either, but usually DOES
    // have a real OUT (falls through to the stray-OUT-only branch below,
    // which shows that real time); Special's whole design point is the real
    // tap time is always what's recorded and shown, unlike Event.
    if (isEventShift_(scheduled)) {
      // Time In is always synthesized here (this branch is only reached
      // with no real IN at all -- see the comment above). Time Out,
      // though, must not overwrite a real stray OUT tap (an offline-sync
      // edge case, a backdated OUT, etc.) -- same "fill in only the
      // missing side" rule as the real-IN branch above and
      // writeMonthlyReportData_ (Report.gs); an earlier version of this
      // branch synthesized both unconditionally, silently discarding a
      // real OUT from what the employee sees here even though it stayed
      // correctly recorded in AttendanceLog itself.
      var eventStart = getShiftStartTime_(scheduled);
      var eventEnd = entry && entry.timeOut ? null : getShiftEndTime_(scheduled);
      days.push({
        day: d,
        date: Utilities.formatDate(new Date(year, month - 1, d), tz, 'yyyy-MM-dd'),
        timeIn: eventStart ? minutesToHHMM_(eventStart.hour * 60 + eventStart.minute) : '',
        timeOut: entry && entry.timeOut
          ? Utilities.formatDate(entry.timeOut, tz, 'HH:mm')
          : eventEnd
            ? minutesToHHMM_(eventEnd.hour * 60 + eventEnd.minute)
            : '',
        shift: scheduled,
        note: '',
        late: false,
        ot: false,
        otMinutes: 0,
        otQuarters: 0,
        overBreak: overBreak
      });
      continue;
    }

    // Non-Event day with a stray OUT-only row (no matching IN) -- same case
    // as above, just without an Event day's synthetic official hours to
    // fall back on. The real OUT time shows; Shift falls back to whatever's
    // scheduled that day -- entry.shift (aggregateMonthLogs_, Report.gs) is
    // only ever written in the same block that sets timeIn, and this branch
    // is only reached when timeIn is falsy, so entry.shift is provably
    // always '' here; `scheduled` is the only real source -- most relevantly
    // the END day of an overnight Special Shift, which always has a real
    // OUT here but never a Shift value of its own. Nothing to be "late" or
    // earn OT against without a real IN.
    if (entry) {
      var strayRowShiftLabel = scheduled || '';
      // A day with ANY stray log row (e.g. a Break tapped with no matching
      // IN; aggregateMonthLogs_ stubs an entry for that day regardless of
      // what kind of row caused it) used to always render note: '' here,
      // silently dropping a Sick-Leave/Holiday-type label even when
      // looksLikeScheduleLabel_ would say it's one -- the Kiosk only ever
      // renders `note`, never `shift` (real bug, caught 2026-12-01
      // investigating a Sick Leave day showing blank). Fixed below, but
      // ONLY when there's no real OT/overBreak signal to show instead --
      // a stray row can carry genuine OT (e.g. the overnight-shift END day
      // above, or a backdated OT add on a day Schedule happens to label a
      // day off) and that figure is money, so it must keep taking priority
      // over a same-day label exactly like it already did before this fix
      // (code review caught the label silently swallowing it otherwise).
      // Single source of truth for "does this stray row carry real OT" --
      // fed into both `ot` below and the note-suppression check, so a
      // future change to what counts as OT here (a third OT-bearing field,
      // a new eligibility check) can't update one and silently leave the
      // other stale, same reasoning as factoring looksLikeScheduleLabel_
      // out above.
      var strayRowHasOt = !!(entry.otMinutes || entry.otQuarters);
      var strayRowHasOtOrOverBreak = strayRowHasOt || overBreak;
      days.push({
        day: d,
        date: Utilities.formatDate(new Date(year, month - 1, d), tz, 'yyyy-MM-dd'),
        timeIn: '',
        timeOut: entry.timeOut ? Utilities.formatDate(entry.timeOut, tz, 'HH:mm') : '',
        shift: strayRowShiftLabel,
        note: (!strayRowHasOtOrOverBreak && looksLikeScheduleLabel_(strayRowShiftLabel)) ? strayRowShiftLabel : '',
        late: false,
        ot: strayRowHasOt,
        otMinutes: entry.otMinutes || 0,
        otQuarters: entry.otQuarters || 0,
        overBreak: overBreak
      });
      continue;
    }

    // Only consulted for days with no actual punch -- lets a day scheduled
    // as "Leave"/"Holiday"/anything else non-time-based show that label
    // instead of sitting blank. No hardcoded list of which labels count:
    // whatever's typed into the Schedule sheet for that day is shown
    // verbatim as long as it doesn't look like a real shift's clock time,
    // so a brand new option (e.g. "Sick Leave") works here the moment it's
    // added to the Shift dropdown -- nothing in this function needs to
    // change for it.
    if (looksLikeScheduleLabel_(scheduled)) {
      days.push({
        day: d,
        date: Utilities.formatDate(new Date(year, month - 1, d), tz, 'yyyy-MM-dd'),
        timeIn: '',
        timeOut: '',
        shift: scheduled,
        note: scheduled,
        late: false,
        ot: false,
        otMinutes: 0,
        otQuarters: 0,
        // overBreak is naturally always false here -- this branch is only
        // reached when `entry` itself is falsy (see this function's own
        // top comment on overBreak), same reuse of the one shared variable
        // as every other branch, not a hardcoded literal.
        overBreak: overBreak
      });
    }
  }
  return days;
}

/**
 * One employee's Unpaid Leave fields for a Kiosk My Schedule response --
 * shared by all 3 Kiosk handlers that build one of these per employee/month
 * (handleKioskMyAttendance_, handleKioskMyAttendanceBulk_,
 * handleKioskScheduleSyncAll_) specifically so a future field/behavior
 * change here can't be made in 2 of the 3 and silently forgotten in the
 * third the way this one almost was (real review catch, 2026-11-14 -- this
 * feature's first draft added it to only 2 of the 3, missing the device-
 * wide daily sync that pre-caches everyone's current month for offline
 * fallback). Takes the already-resolved salaryForMonth rather than fetching
 * it itself -- each of the 3 callers reads "Salary YYYY-MM" at a different
 * granularity (once for a single month, once per month in a loop, once for
 * a whole batch), so fetching belongs at the call site, not duplicated
 * here.
 *
 * Returns { unpaidLeaveDays, unpaidLeaveDeduction, unpaidLeaveDetail } --
 * unpaidLeaveDeduction already '' -> null converted, same convention
 * every other surface of this figure uses. unpaidLeaveDays/
 * unpaidLeaveDetail were dropped from this function's first draft (review
 * flagged them as unused dead plumbing, since the UI at the time only
 * showed the Baht figure) and are back as of the Days Worked & Unpaid
 * Leave tap-to-expand redesign (KioskScreen.tsx, 2026-11-14), which needs
 * both the day count (the box's own mini-stat value) and the day list
 * (the popup) alongside the total.
 *
 * Deliberately does NOT fall back to a Historical Summary row the way
 * getEffectiveMonthTotals_ (HistoricalSummary.gs) does for this same
 * figure on the Summary tab/Dashboard/Print Report PDF -- this matches
 * every OTHER figure on the Kiosk's My Schedule screen (daysWorked,
 * lateCount, overCount, OT), none of which fall back to Historical
 * Summary either (that fallback was deliberately scoped to the Summary
 * tab/Dashboard/PDF only when it was built, per CLAUDE.md). Paging My
 * Schedule back to one of the pre-launch backfilled months will show no
 * Unpaid Leave Deduction (along with no real days/late/OT figures
 * either) even if that month happens to have both a Historical Summary
 * row AND a Salary sheet -- a known, pre-existing Kiosk limitation this
 * feature doesn't change, not a new gap specific to it.
 *
 * unpaidLeaveDays is DERIVED from unpaidLeaveDetail (summed here, 1 per
 * full-day entry + 0.5 per half-day entry) rather than computed via a
 * second, independent scan (countUnpaidLeaveDaysForEmployee_) -- an
 * earlier version of this function called both, which meant the box's
 * day-count number and its own popup's day list were only ever
 * guaranteed to agree by the two scans happening to stay in lockstep,
 * not by construction (real review catch, 2026-11-16: countLeavesForEmployee_,
 * which countUnpaidLeaveDaysForEmployee_ wraps, and leaveDetailForEmployee_,
 * which unpaidLeaveDetailForEmployee_ wraps, are two separately-written
 * copies of the same HALF_DAY_LEAVE_COUNTS_AS_ branching -- a future edit
 * to one and not the other would have silently desynced them). Note
 * `unpaidLeaveDetail.length` is NOT the day count on its own -- a half-
 * day entry is still one array entry worth 0.5, not 1, so this sums over
 * each entry's `half` flag rather than just counting entries.
 */
function kioskUnpaidLeaveFields_(emp, scheduledShiftsForEmployee, salaryForMonth) {
  var unpaidLeaveDetail = unpaidLeaveDetailForEmployee_(scheduledShiftsForEmployee);
  var unpaidLeaveDays = unpaidLeaveDetail.reduce(function (sum, entry) { return sum + (entry.half ? 0.5 : 1); }, 0);
  var unpaidLeaveDeduction = computeUnpaidLeaveDeduction_(emp, salaryForMonth, unpaidLeaveDays);
  return {
    unpaidLeaveDays: unpaidLeaveDays,
    unpaidLeaveDeduction: unpaidLeaveDeduction === '' ? null : unpaidLeaveDeduction,
    unpaidLeaveDetail: unpaidLeaveDetail
  };
}

/**
 * Lets an employee check their own month's check-in/out times right from the
 * kiosk, by re-entering their same 4-digit KioskPIN -- no admin session
 * needed. Defaults to the current year/month if not given.
 */
function handleKioskMyAttendance_(params) {
  if (!checkApiKey_(params.apiKey)) return fail_('unauthorized', 'Invalid API key');
  if (!params.pin) return fail_('bad_request', 'pin is required');

  var found = findEmployeeByKioskPin_(params.pin);
  if (!found) return fail_('not_found', 'Code not recognized');

  var now = new Date();
  var year = Number(params.year) || now.getFullYear();
  var month = Number(params.month) || (now.getMonth() + 1);
  var tz = Session.getScriptTimeZone();

  // The fast bounded-tail read only reliably covers recent activity -- fine
  // for the default (current month, checked by almost everyone almost every
  // day) but a genuinely past month someone deliberately navigates back to
  // could already have scrolled out of that tail once AttendanceLog grows
  // enough, silently coming back empty. Full-sheet read only for that
  // deliberate, occasional case; the everyday current-month path is
  // untouched, so this can't slow down or time out the routine check-in rush.
  var isCurrentMonth = year === now.getFullYear() && month === now.getMonth() + 1;
  var dayLogs = (isCurrentMonth ? getRecentMonthLogsByEmployee_(year, month) : getMonthLogsByEmployee_(year, month))[found.row.EmployeeID] || {};
  var scheduledShiftsForMonth = (getScheduledShiftsForMonth_(year, month))[found.row.EmployeeID] || {};

  var days = buildMyAttendanceDays_(year, month, dayLogs, scheduledShiftsForMonth, tz);
  // otUnit is a per-EMPLOYEE fact (Department), not derivable from the
  // month's own totals -- a month with genuinely zero OT would otherwise
  // leave the Kiosk unable to tell "0 minutes" from "0 quarters" apart, so
  // this is sent even when both totals below are 0. Totals reuse
  // sumMonthTotals_ (Report.gs) rather than re-summing `days` here, so this
  // can never drift from what the Report/Summary sheets show for the same
  // month.
  var otUnit = otUnitForDepartment_(found.row.Department);
  var daysInMonth = new Date(year, month, 0).getDate();
  var monthTotals = sumMonthTotals_(dayLogs, scheduledShiftsForMonth, daysInMonth);
  // One combined read of the "Salary YYYY-MM" sheet for both the OT
  // Eligible override below AND this month's salary (needed further down
  // for computeUnpaidLeaveDeduction_) -- getSalaryAndOtEligibilityForMonth_
  // (above) exists specifically so this handler doesn't read that same
  // sheet twice via getOtEligibilityForMonth_ + getSalaryForMonth_
  // separately.
  var salaryAndEligibility = getSalaryAndOtEligibilityForMonth_(year, month);
  // Per-month "OT Eligible" override (Salary sheet column, see
  // getOtEligibilityForMonth_) -- so an employee paging back to a month
  // the admin flagged (e.g. their own first month, not paid OT) never
  // sees a number here the Dashboard/Summary/PDF disagree with. Only the
  // two OT totals are zeroed -- daysWorked/lateCount/overCount stay real,
  // and there's no otPay figure on the Kiosk to begin with.
  if (salaryAndEligibility.eligible[found.row.EmployeeID] === false) {
    monthTotals.otMinutesTotal = 0;
    monthTotals.otQuartersTotal = 0;
  }
  // getAllowancesForEmployeeMonth_ (Allowances.gs) reads the whole
  // Allowances sheet once per call -- unlike handleKioskMyAttendanceBulk_/
  // handleKioskScheduleSyncAll_ below (which each read it exactly once no
  // matter how many months/employees they cover), THIS handler pays that
  // same full-sheet read on every single live fetch: every My Schedule PIN
  // entry AND every Prev/Next month tap (goToScheduleMonth calls this
  // directly, one request per tap). Accepted for now -- Allowances only
  // grows from deliberate admin entries (not auto-generated), so it stays
  // small for a long time -- but if it ever becomes large enough to slow
  // down rapid Prev/Next paging, this is the place a per-request cache
  // (same idea as getCachedEmployees_, Utils.gs) would need to go.
  var allowanceEntries = getAllowancesForEmployeeMonth_(found.row.EmployeeID, year, month);
  // kioskUnpaidLeaveFields_ (above) -- added 2026-11-14 so My Schedule can
  // finally show an employee their own Unpaid Leave Deduction, which
  // until now was backend/Dashboard-only. `scheduledShiftsForMonth` is
  // already narrowed to just this one employee's { day: shift } above.
  var unpaidLeave = kioskUnpaidLeaveFields_(found.row, scheduledShiftsForMonth, salaryAndEligibility.salary[found.row.EmployeeID]);
  return ok_({
    name: found.row.Name,
    year: year,
    month: month,
    days: days,
    otUnit: otUnit,
    // Same sumMonthTotals_ result the Report/Summary sheets and Dashboard
    // already use for this figure (see getDashboardSummaryData_, Report.gs)
    // -- added 2026-11-03 so My Schedule can finally show an employee how
    // many days they worked this month, which until now wasn't surfaced
    // anywhere on the Kiosk at all.
    daysWorked: monthTotals.daysWorked,
    otMinutesTotal: monthTotals.otMinutesTotal,
    otQuartersTotal: monthTotals.otQuartersTotal,
    lateCount: monthTotals.lateCount,
    overCount: monthTotals.overCount,
    // One source list (allowanceEntries, above) feeds both the total and
    // its itemized breakdown -- same "can never drift apart" reasoning
    // getDashboardSummaryData_'s specialAllowance/specialAllowanceDetail
    // pair documents (Report.gs). allowanceDetail backs the tap-to-expand
    // breakdown on the Kiosk's Allowance box (KioskScreen.tsx) -- each
    // entry rounded the same way sumRoundedAllowances_ rounds it before
    // summing, so the itemized lines always add up to exactly the total
    // above them.
    allowanceTotal: sumRoundedAllowances_(allowanceEntries),
    allowanceDetail: roundedAllowanceDetail_(allowanceEntries),
    unpaidLeaveDays: unpaidLeave.unpaidLeaveDays,
    unpaidLeaveDeduction: unpaidLeave.unpaidLeaveDeduction,
    unpaidLeaveDetail: unpaidLeave.unpaidLeaveDetail
  });
}

var MY_ATTENDANCE_BULK_MONTHS = 12; // how many months back (including the current one) the app silently pre-syncs when My Schedule opens

/**
 * Same data as handleKioskMyAttendance_, but for the last
 * MY_ATTENDANCE_BULK_MONTHS months in one call instead of one month per
 * call -- the app fires this once in the background right after a
 * successful My Schedule PIN entry, then caches every month it gets back
 * on-device, so paging Prev/Next through recent history is instant instead
 * of paying a live round trip (and, for any month but the current one, a
 * full-sheet read -- see handleKioskMyAttendance_) on every single tap.
 * Reads AttendanceLog exactly once (aggregateMonthLogs_ takes the already-
 * read values and just re-filters them per month) no matter how many months
 * this covers, unlike calling handleKioskMyAttendance_ N times over -- that
 * repeated full-sheet read is the one this function was written to avoid,
 * since AttendanceLog is by far the biggest sheet here. getScheduledShiftsForMonth_
 * still reads its own "Schedule YYYY-MM" sheet once per month either way
 * (each is its own small sheet, so N reads of those cost little next to the
 * AttendanceLog savings above).
 */
function handleKioskMyAttendanceBulk_(params) {
  if (!checkApiKey_(params.apiKey)) return fail_('unauthorized', 'Invalid API key');
  if (!params.pin) return fail_('bad_request', 'pin is required');

  var found = findEmployeeByKioskPin_(params.pin);
  if (!found) return fail_('not_found', 'Code not recognized');

  var tz = Session.getScriptTimeZone();
  var now = new Date();
  var employeeId = found.row.EmployeeID;
  var logValues = getSheet_('AttendanceLog').getDataRange().getValues();
  // Per-employee, not per-month -- see handleKioskMyAttendance_'s identical
  // comment for why this travels alongside every month's totals instead of
  // being inferred from them.
  var otUnit = otUnitForDepartment_(found.row.Department);
  // Read once, filtered down to this one employee immediately -- unlike
  // getScheduledShiftsForMonth_ (a separate "Schedule YYYY-MM" sheet per
  // month, so reading it per-month-in-the-loop is already the minimum
  // possible work), Allowances is ONE sheet covering every employee/month,
  // so calling getAllowancesForEmployeeMonth_/getAllowancesForMonth_ inside
  // the loop below would re-read that same whole sheet
  // MY_ATTENDANCE_BULK_MONTHS times over for nothing, and filtering by year/
  // month alone (without this employeeId narrowing too) would mean every
  // one of those MY_ATTENDANCE_BULK_MONTHS passes re-scans every OTHER
  // employee's rows as well. String(employeeId) matches readAllowanceRows_'s
  // own String(row[idCol]) (Allowances.gs) and handleKioskScheduleSyncAll_'s
  // identical cast below -- employeeId here is the raw, uncast Employees-
  // sheet cell (unlike those two), so comparing it with === against an
  // already-string value without this cast would silently never match if
  // Sheets ever hands this cell back as a Number instead of a String.
  var employeeAllowanceRows = readAllowanceRows_().filter(function (a) { return a.employeeId === String(employeeId); });

  var months = [];
  for (var i = 0; i < MY_ATTENDANCE_BULK_MONTHS; i++) {
    var monthDate = new Date(now.getFullYear(), now.getMonth() - i, 1);
    var year = monthDate.getFullYear();
    var month = monthDate.getMonth() + 1;

    var dayLogs = (aggregateMonthLogs_(logValues, year, month))[employeeId] || {};
    var scheduledShiftsForMonth = (getScheduledShiftsForMonth_(year, month))[employeeId] || {};
    var daysInMonth = new Date(year, month, 0).getDate();
    var monthTotals = sumMonthTotals_(dayLogs, scheduledShiftsForMonth, daysInMonth);
    // One combined read of the "Salary YYYY-MM" sheet for both the OT
    // Eligible override below and this month's salary (needed for
    // computeUnpaidLeaveDeduction_) -- see getSalaryAndOtEligibilityForMonth_'s
    // own doc comment for why this replaced two separate reads
    // (getOtEligibilityForMonth_ + getSalaryForMonth_) of the same sheet,
    // which otherwise doubled that sheet's I/O on this already
    // MY_ATTENDANCE_BULK_MONTHS-times-per-login loop.
    var monthSalaryAndEligibility = getSalaryAndOtEligibilityForMonth_(year, month);
    // Same per-month "OT Eligible" override as handleKioskMyAttendance_'s
    // identical comment -- read per month in this loop, same granularity
    // as scheduledShiftsForMonth just above (one small sheet read per
    // month either way).
    if (monthSalaryAndEligibility.eligible[employeeId] === false) {
      monthTotals.otMinutesTotal = 0;
      monthTotals.otQuartersTotal = 0;
    }
    var monthAllowanceEntries = employeeAllowanceRows.filter(function (a) {
      return a.year === year && a.month === month;
    });
    // kioskUnpaidLeaveFields_ (above) -- same addition as
    // handleKioskMyAttendance_'s own, kept in sync here too, otherwise a
    // month paged in from this bulk/cached path would show no deduction
    // until the next live fetch overwrote it.
    var monthUnpaidLeave = kioskUnpaidLeaveFields_(found.row, scheduledShiftsForMonth, monthSalaryAndEligibility.salary[employeeId]);
    months.push({
      year: year,
      month: month,
      days: buildMyAttendanceDays_(year, month, dayLogs, scheduledShiftsForMonth, tz),
      otUnit: otUnit,
      // Same addition as handleKioskMyAttendance_'s own daysWorked, kept in
      // sync here too -- otherwise a month paged in from this bulk/cached
      // path (see this function's own doc comment) would show no Days
      // Worked until the next live fetch overwrote it.
      daysWorked: monthTotals.daysWorked,
      otMinutesTotal: monthTotals.otMinutesTotal,
      otQuartersTotal: monthTotals.otQuartersTotal,
      lateCount: monthTotals.lateCount,
      overCount: monthTotals.overCount,
      allowanceTotal: sumRoundedAllowances_(monthAllowanceEntries),
      allowanceDetail: roundedAllowanceDetail_(monthAllowanceEntries),
      unpaidLeaveDays: monthUnpaidLeave.unpaidLeaveDays,
      unpaidLeaveDeduction: monthUnpaidLeave.unpaidLeaveDeduction,
      unpaidLeaveDetail: monthUnpaidLeave.unpaidLeaveDetail
    });
  }

  return ok_({ name: found.row.Name, months: months });
}

/**
 * Every active employee's CURRENT month, in one call -- the device-wide
 * daily background sync (see useScheduleSync in the app) that runs once a
 * day so every employee's My Schedule is already cached on-device before
 * anyone ever opens it, instead of only caching it after someone happens to
 * open it live (see cacheCurrentScheduleSnapshot in the app). No PIN --
 * unlike handleKioskMyAttendance_/handleKioskMyAttendanceBulk_, this isn't
 * one employee looking themselves up, it's the device itself syncing
 * everyone at once, same auth shape as handleKioskDirectory_.
 *
 * Reads Employees, AttendanceLog and this month's Schedule sheet exactly
 * ONCE each (getRecentMonthLogsByEmployee_/getScheduledShiftsForMonth_
 * already return every employee's data in one pass -- see their own doc
 * comments; Employees is read directly below, in raw sheet-row order,
 * rather than via getAllEmployees_(), which would mean a SECOND full read
 * of the same sheet plus losing the row order this needs -- see the PIN
 * tie-break note below), then builds each employee's day list from that
 * same in-memory data, so this costs the same one-time reads no matter how
 * many employees there are. Bounded-tail AttendanceLog read (not the
 * full-history one Report/Recompute use) is correct and intentional here --
 * same reasoning as handleKioskMyAttendance_'s current-month case, which
 * this mirrors for every employee at once instead of just one.
 */
function handleKioskScheduleSyncAll_(params) {
  if (!checkApiKey_(params.apiKey)) return fail_('unauthorized', 'Invalid API key');

  var now = new Date();
  var year = now.getFullYear();
  var month = now.getMonth() + 1;
  var tz = Session.getScriptTimeZone();

  var logsByEmployee = getRecentMonthLogsByEmployee_(year, month);
  var scheduledShiftsByEmployee = getScheduledShiftsForMonth_(year, month);
  // One read for the whole batch, same reasoning as logsByEmployee/
  // scheduledShiftsByEmployee above -- getAllowancesForMonth_ already
  // returns a per-employeeId map, so this is a direct fit for the
  // per-employee loop below with no further reshaping needed.
  var allowancesByEmployee = getAllowancesForMonth_(year, month);
  // One combined read of the "Salary YYYY-MM" sheet for both the OT
  // Eligible override below and this month's salary (needed for
  // kioskUnpaidLeaveFields_/computeUnpaidLeaveDeduction_, added
  // 2026-11-14) -- one read for the whole batch, same reasoning as
  // allowancesByEmployee just above, via getSalaryAndOtEligibilityForMonth_
  // instead of getOtEligibilityForMonth_ alone now that both are needed.
  var salaryAndEligibilityByEmployee = getSalaryAndOtEligibilityForMonth_(year, month);

  // getCachedEmployees_ (Utils.gs) rather than a fresh sheet.getDataRange()
  // read or getAllEmployees_() -- same raw row order findEmployeeByKioskPin_
  // resolves PINs by (needed for the tie-break below), already cached for
  // 5 minutes specifically to spare the Employees sheet repeated reads.
  var employeeData = getCachedEmployees_();
  var headers = employeeData.headers;
  var idCol = headers.indexOf('EmployeeID');
  var nameCol = headers.indexOf('Name');
  var activeCol = headers.indexOf('Active');
  var pinCol = headers.indexOf('KioskPIN');
  var deptCol = headers.indexOf('Department');
  var daysInMonth = new Date(year, month, 0).getDate();

  var seenPins = {};
  var employees = [];
  for (var i = 0; i < employeeData.rows.length; i++) {
    var row = employeeData.rows[i];
    var rawPin = String(row[pinCol] || '').trim();
    if (!rawPin) continue;
    var pin = pad4_(rawPin);
    // First match in row order wins the PIN -- same tie-break
    // findEmployeeByKioskPin_ itself uses (Utils.gs), checked BEFORE the
    // Active filter below so it matches live resolution exactly: even an
    // Inactive row earlier in the sheet still "claims" a shared PIN,
    // because that's genuinely who the live Kiosk would resolve it to too
    // (findEmployeeByKioskPin_ doesn't check Active either). A later
    // Active employee stuck behind a duplicated PIN is already unreachable
    // at the Kiosk today, not a state this sync should paper over by
    // caching them under a PIN that doesn't actually reach them live --
    // checkEmployeesSheet_ is what surfaces that mistake for an admin to fix.
    if (seenPins[pin]) continue;
    seenPins[pin] = true;
    if (!isTrue_(row[activeCol])) continue;

    var employeeId = String(row[idCol]);
    var name = row[nameCol];
    // One employee's malformed Schedule cell (or anything else
    // buildMyAttendanceDays_ might choke on) must not fail the whole batch
    // -- unlike handleKioskMyAttendance_, where a throw only ever affects
    // that one person's own live lookup, an uncaught throw here would fail
    // this entire response and silently cancel today's sync for every
    // other employee too. Skipped (not included with empty/wrong days) on
    // failure -- that employee just falls back to a live fetch only, same
    // as before this feature existed, rather than caching something
    // misleading for them.
    try {
      var dayLogs = logsByEmployee[employeeId] || {};
      var scheduledShiftsForMonth = scheduledShiftsByEmployee[employeeId] || {};
      // Per-employee, not derivable from this month's own totals -- see
      // handleKioskMyAttendance_'s identical comment.
      var otUnit = otUnitForDepartment_(row[deptCol]);
      var monthTotals = sumMonthTotals_(dayLogs, scheduledShiftsForMonth, daysInMonth);
      if (salaryAndEligibilityByEmployee.eligible[employeeId] === false) {
        monthTotals.otMinutesTotal = 0;
        monthTotals.otQuartersTotal = 0;
      }
      // kioskUnpaidLeaveFields_ (above) -- same addition as
      // handleKioskMyAttendance_'s own, kept in sync here too (real review
      // catch, 2026-11-14 -- this feature's first draft missed this one of
      // the 3 Kiosk handlers entirely, see that helper's own doc comment).
      // row[deptCol] wrapped in a minimal { Department: ... } object --
      // this loop only has the raw Employees-sheet row array, not a named-
      // property record like found.row in the other 2 handlers.
      // computeUnpaidLeaveDeduction_ doesn't currently read emp.Department
      // at all (every department uses the same formula as of 2026-11-14's
      // interim decision), but still takes `emp` as its first parameter
      // for a possible future department-specific formula -- this wrapper
      // just satisfies that same signature the other 2 handlers' found.row
      // already does.
      var unpaidLeave = kioskUnpaidLeaveFields_({ Department: row[deptCol] }, scheduledShiftsForMonth, salaryAndEligibilityByEmployee.salary[employeeId]);
      employees.push({
        pin: pin,
        name: name,
        days: buildMyAttendanceDays_(year, month, dayLogs, scheduledShiftsForMonth, tz),
        otUnit: otUnit,
        // Same addition as handleKioskMyAttendance_'s own daysWorked --
        // this is the device-wide daily sync that pre-caches everyone's
        // CURRENT month, so without it an employee opening My Schedule on
        // this cached snapshot (before their own live fetch ever runs)
        // would see no Days Worked figure at all.
        daysWorked: monthTotals.daysWorked,
        otMinutesTotal: monthTotals.otMinutesTotal,
        otQuartersTotal: monthTotals.otQuartersTotal,
        lateCount: monthTotals.lateCount,
        overCount: monthTotals.overCount,
        allowanceTotal: sumRoundedAllowances_(allowancesByEmployee[employeeId]),
        allowanceDetail: roundedAllowanceDetail_(allowancesByEmployee[employeeId]),
        unpaidLeaveDays: unpaidLeave.unpaidLeaveDays,
        unpaidLeaveDeduction: unpaidLeave.unpaidLeaveDeduction,
        unpaidLeaveDetail: unpaidLeave.unpaidLeaveDetail
      });
    } catch (e) {
      Logger.log('handleKioskScheduleSyncAll_: skipped ' + employeeId + ' (' + name + '): ' + e.message);
    }
  }

  return ok_({ year: year, month: month, employees: employees });
}

/**
 * One-off repair: recomputes Shift + Late (from the current Schedule sheet)
 * for every IN row, and OTMinutes for every Japanese OUT row, within
 * [startDay, endDay] of the given month. Fixes rows recorded when the
 * Schedule cell was still blank at check-in time -- Late/Shift/OT get frozen
 * in then and are never re-checked automatically.
 *
 * The Schedule sheet is authoritative whenever it holds an explicit value
 * for that employee/day -- INCLUDING over an IN row whose Shift came from
 * the employee's own Kiosk pick (ShiftPicked=TRUE), so an admin correcting a
 * wrong shift (either in the Schedule sheet, or by fixing what the employee
 * mistakenly picked at the Kiosk) always takes effect on the next Recompute.
 * A ShiftPicked row is left untouched ONLY while the Schedule cell is still
 * genuinely blank -- there's nothing to correct it against yet, and blindly
 * writing blank there would run writeScheduleShiftCell_ backwards: an
 * unrelated later edit to that month's Schedule sheet (e.g. Create/Update
 * Schedule Sheet backfilling a blank row for a different employee) must
 * never overwrite an already-correct picked shift back to blank/wrong.
 *
 * "Japanese" is decided from each employee's *current* Employees sheet
 * Department, not the Department value frozen onto the old row -- old rows
 * can carry a stale label (e.g. "Japanese Staff" from before Department was
 * standardized to just "Japanese"/"Thai") that would otherwise make this
 * silently skip them even after the employee record itself is fixed.
 *
 * Thai/non-Japanese OTQuarters IS recomputed too, but only for rows that
 * already have OT=TRUE -- unlike Japanese OT (always auto-computed
 * regardless of button), Thai OT only counts if the employee pressed
 * "OUT OT" specifically, and AttendanceLog doesn't keep that raw button
 * choice separate from the already-computed OTQuarters value, so a blank
 * Schedule and "pressed plain OUT" both look identical (OTQuarters=0)
 * after the fact -- there's no reliable way to tell those apart, so a row
 * that's currently OT=FALSE is left alone rather than risk inventing OT
 * nobody asked for. A row that's already OT=TRUE has no such ambiguity
 * (the employee did press OUT OT), so its OTQuarters count gets refreshed
 * against the (possibly corrected) shift, same as Japanese.
 *
 * Also can't help a day with no OUT row at all (forgot to check out) -- there's
 * no real clock-out time to compute anything from.
 *
 * Safe to run repeatedly on the same range. Edit YEAR/MONTH/START_DAY/END_DAY
 * below, then select runRecomputeLateAndOt in the editor's toolbar dropdown
 * and Run. Check View > Logs for a summary.
 *
 * Split 2026-10-02 into this preview (all computation, no sheet write) and
 * commitRecomputeResult_ below (just the write) -- a real risk surfaced by
 * the Half Day Leave fix (see SHIFTS' own comment):
 * recomputing a day whose Schedule cell now says Half Day AM (never has OT)
 * when it used to say an ordinary shift would silently zero out already-
 * earned, genuinely correct OT with no way to tell afterward it ever had a
 * different value. Splitting the write out lets a caller inspect
 * `otRegressions` and let an admin confirm (or decline, and keep those
 * specific rows' OT untouched) BEFORE anything lands on the sheet -- see
 * menuRecomputeLateOtOneMonth_ (Menu.gs) for the interactive version and
 * runRecomputeLateAndOt below for the auto-skip-and-log version.
 *
 * `protectExistingShifts` (added 2026-10-14 for the daily unattended
 * trigger, see runRecomputeCurrentMonthAutomatic_ -- defaults falsy,
 * existing callers unchanged): when true, an IN row whose Shift column
 * already holds a real value is left completely untouched (not even
 * re-derived) whenever the Schedule sheet has nothing to say about that
 * employee/day (scheduledShift blank) -- see shiftProtectedCount below.
 * Off by default because every EXISTING caller (the interactive menu item,
 * the Admin one-off) is only ever run by a human who just finished setting
 * up the month's Schedule sheet, so a blank schedule cell there reliably
 * means "this employee genuinely has no shift that day," which Recompute
 * is supposed to propagate. The new unattended daily trigger has no such
 * guarantee -- it could run before anyone's touched the month's Schedule
 * sheet at all, and a blank cell then means "not filled in yet," not "no
 * shift" -- silently blanking real, already-recorded Shift/Late data in
 * that case was a real gap caught in review (OT already had this kind of
 * protection via otRegressions; Shift/Late never did).
 */
function previewRecomputeLateAndOt_(year, month, startDay, endDay, protectExistingShifts) {
  var sheet = getSheet_('AttendanceLog');
  var lastRow = sheet.getLastRow();
  var lastCol = sheet.getLastColumn();
  if (lastRow < 2) return { empty: true, inRowsUpdated: 0, outRowsUpdated: 0, otRegressions: [], shiftProtectedCount: 0 };

  var headers = sheet.getRange(1, 1, 1, lastCol).getValues()[0];
  var tsCol = headers.indexOf('Timestamp');
  var idCol = headers.indexOf('EmployeeID');
  var typeCol = headers.indexOf('Type');
  var shiftCol = headers.indexOf('Shift');
  var lateCol = headers.indexOf('Late');
  var otCol = headers.indexOf('OT');
  var otMinCol = headers.indexOf('OTMinutes');
  var otQCol = headers.indexOf('OTQuarters');
  var shiftPickedCol = headers.indexOf('ShiftPicked'); // -1 on a sheet from before this column existed -- every row just behaves as before (schedule-recomputed), see below

  // Find exactly which sheet rows belong to this month by scanning ONLY the
  // Timestamp column first (1 column instead of all of them) -- cheap even
  // once AttendanceLog has years of history piled up. Every row gets
  // checked, none skipped or guessed at, so a backdated entry landing
  // anywhere in the sheet regardless of which date it's actually for (see
  // recordBackdatedAttendance_) still gets found correctly -- this just
  // reads less data per row to find it, it doesn't assume the sheet is in
  // date order.
  var allTimestamps = sheet.getRange(2, tsCol + 1, lastRow - 1, 1).getValues();
  var minRow = -1, maxRow = -1;
  for (var r = 0; r < allTimestamps.length; r++) {
    var t = new Date(allTimestamps[r][0]);
    if (t.getFullYear() === year && t.getMonth() + 1 === month) {
      if (minRow === -1) minRow = r + 2; // +2: allTimestamps[0] is sheet row 2 (row 1 is the header)
      maxRow = r + 2;
    }
  }
  if (minRow === -1) return { empty: true, inRowsUpdated: 0, outRowsUpdated: 0, otRegressions: [], shiftProtectedCount: 0 }; // nothing recorded for this month at all

  // Now read full width, but only the row range that could possibly matter
  // -- everything from here down is IDENTICAL logic to before, just working
  // on this bounded slice (indexed from 0) instead of the whole sheet
  // (indexed from 1, with the header at 0). Absolute sheet row for
  // sliceValues[i] is (minRow + i).
  var sliceValues = sheet.getRange(minRow, 1, maxRow - minRow + 1, lastCol).getValues();

  // Read the month's Schedule sheet ONCE up front instead of calling
  // getScheduledShift_ per row -- that helper re-reads the whole Schedule
  // sheet on every call, which is fine for a single live check-in/out but
  // was blowing past Apps Script's 6-minute execution cap here once
  // AttendanceLog grew past a few hundred rows (one Schedule sheet read per
  // matching row, times hundreds of rows).
  var shiftsForMonth = getScheduledShiftsForMonth_(year, month);

  // Same idea for the writes: mutate `sliceValues` in memory and write each
  // touched column back in one batched call at the end, instead of a
  // separate setValue() network round-trip per row.
  var shiftByEmployeeDay = {};
  // Tracks which IN row's timestamp currently "owns" shiftByEmployeeDay for
  // each employee/day -- EARLIEST IN wins. Note this is a coarser, DAY-level
  // model than the live/offline/backdated write paths' own OUT pairing
  // (findStintStartInLog_/findStintStartInForDate_, since 2026-10-02): this
  // function never touches DurationMinutes at all (only Shift/Late on IN
  // rows and OT on OUT rows), and applies ONE shift value to every OUT that
  // day for OT-eligibility purposes, rather than pairing each OUT with its
  // own specific stint's IN -- a simplification that predates this change
  // and isn't being revisited here. In ordinary use every IN that day
  // already carries the SAME shift anyway (same Schedule-sheet cell), so
  // this tie-break only matters on the rarer day a picked/special shift (or
  // a mis-tap) makes them differ -- earliest-wins is simply a deterministic,
  // documented choice for that case, not a claim of stint-level precision.
  // Needed because a day can have more than one IN row (a genuine mis-tap,
  // offline-sync duplicate, admin backdated fix alongside a real Kiosk tap)
  // processed in arbitrary sheet order here -- without this, whichever row
  // happened to be LAST in sheet order would silently decide
  // shiftByEmployeeDay, which could be the wrong one.
  var earliestInTsByKey = {};
  var inRowsUpdated = 0;
  var outRowsUpdated = 0;
  // Rows where a real, already-recorded non-zero OT is about to become 0
  // under the newly-resolved shift (the Half Day Leave failure mode this
  // split exists for, but general enough to catch any cause) -- collected
  // here, acted on by the caller, never silently written. See this
  // function's own doc comment.
  var otRegressions = [];
  // Only incremented when protectExistingShifts is true -- see this
  // function's own doc comment on that parameter.
  var shiftProtectedCount = 0;

  for (var i = 0; i < sliceValues.length; i++) {
    var ts = new Date(sliceValues[i][tsCol]);
    if (ts.getFullYear() !== year || ts.getMonth() + 1 !== month) continue;
    var day = ts.getDate();
    if (day < startDay || day > endDay) continue;
    if (sliceValues[i][typeCol] !== 'IN') continue;

    var employeeId = String(sliceValues[i][idCol]);
    var key = employeeId + '|' + day;
    // Strict < (first-encountered-in-sheet-order wins an exact tie), not <=
    // -- matches findStintStartInLog_/findStintStartInForDate_'s own
    // first-encountered tie-break, for the rare case two IN rows land at
    // the identical timestamp (e.g. an admin-backdated entry, written with
    // seconds=0, colliding with a real Kiosk tap's own minute).
    var isEarliestSoFar = !(key in earliestInTsByKey) || ts.getTime() < earliestInTsByKey[key];

    var scheduledShift = (shiftsForMonth[employeeId] && shiftsForMonth[employeeId][day]) || '';

    // A row whose Shift came from the employee's own Kiosk pick (see
    // ShiftPicked/writeScheduleShiftCell_ in the live/offline check-in
    // paths) is left untouched ONLY while the Schedule sheet still has
    // nothing to correct it against (scheduledShift blank) -- that's the
    // case writeScheduleShiftCell_'s own comment describes: the Schedule
    // sheet catches up to what was picked, not the other way around, and an
    // unrelated bulk Schedule-sheet operation touching a still-blank cell
    // must never erase an already-correct picked shift back to blank.
    // Once the Schedule sheet DOES hold an explicit value, though, it wins
    // even over a picked row -- an admin correcting a wrong shift the
    // employee picked at the Kiosk (e.g. they picked 8:00-17:00 instead of
    // their real 8:30-17:30) must take effect on the next Recompute, not be
    // silently skipped forever just because ShiftPicked is set.
    //
    // Known accepted risk: this assumes the Schedule cell reflects reality
    // whenever it's non-blank. writeScheduleShiftCell_ (the live check-in
    // path's best-effort sync of a picked shift back to the Schedule sheet)
    // is deliberately fail-open -- a transient Sheets error there is
    // swallowed so it can never take the check-in itself down with it (see
    // its own doc comment) -- so in the rare case that write silently fails
    // AND the Schedule cell already held some other non-blank value before
    // the employee's pick, this rule would treat that stale value as
    // authoritative on a later Recompute instead of the employee's
    // (correct) pick. Not fixed here: distinguishing "admin deliberately
    // corrected this" from "sync-back silently failed" would need its own
    // tracking column, and the failure this depends on is already logged
    // (Logger.log) and rare enough that a full redesign isn't justified yet.
    var isShiftPickedProtected = shiftPickedCol !== -1 && isTrue_(sliceValues[i][shiftPickedCol]) && !scheduledShift;
    // General protection (see protectExistingShifts' own doc comment above),
    // separate from isShiftPickedProtected's own specific reasoning just
    // above (which applies unconditionally, not gated on the parameter) --
    // this covers any OTHER row that already holds a real Shift value,
    // e.g. an admin-backdated entry, or a legacy row from before the
    // ShiftPicked column existed. Both share the same "leave this row
    // completely untouched" handling below, just for different reasons.
    // Deliberately `!isShiftPickedProtected &&` -- a Kiosk-picked shift row
    // almost always ALSO has a non-blank shiftCol (that's what ShiftPicked
    // means), so without this exclusion shiftProtectedCount would double-
    // count the normal, everyday, totally-expected case of "schedule just
    // hasn't caught up with this employee's pick yet" (which happens for
    // most rows early in a month) as if it were the rare case this count
    // exists to flag -- making the admin email fire constantly on routine
    // activity instead of the genuinely unusual rows (admin-backdated,
    // legacy) it's meant to surface.
    var isGeneralProtected = !isShiftPickedProtected && protectExistingShifts && !scheduledShift && sliceValues[i][shiftCol];
    if (isShiftPickedProtected || isGeneralProtected) {
      if (isGeneralProtected) shiftProtectedCount++;
      if (isEarliestSoFar) {
        earliestInTsByKey[key] = ts.getTime();
        shiftByEmployeeDay[key] = sliceValues[i][shiftCol];
      }
      continue;
    }
    // An Event or Special day is always on time, no matter when the actual
    // tap happened -- same rule eventShiftOverrideTimestamp_ enforces live
    // for Event, and recordAttendance_'s IN branch enforces directly for
    // Special. Recompute has to enforce it too, since it re-derives Late
    // from the raw stored Timestamp (never touches that column) against
    // whatever the Schedule sheet currently says -- without this, running
    // Recompute on a Special day would wrongly flag Late the moment the
    // real tap deviates from the picked start by more than a minute.
    var late = lateForScheduledShift_(scheduledShift, ts);

    sliceValues[i][shiftCol] = scheduledShift;
    sliceValues[i][lateCol] = late;
    if (isEarliestSoFar) {
      earliestInTsByKey[key] = ts.getTime();
      shiftByEmployeeDay[key] = scheduledShift;
    }
    inRowsUpdated++;
  }

  for (var j = 0; j < sliceValues.length; j++) {
    var ts2 = new Date(sliceValues[j][tsCol]);
    if (ts2.getFullYear() !== year || ts2.getMonth() + 1 !== month) continue;
    var day2 = ts2.getDate();
    if (day2 < startDay || day2 > endDay) continue;
    if (sliceValues[j][typeCol] !== 'OUT') continue;

    var employeeId2 = String(sliceValues[j][idCol]);
    var currentEmp = findEmployeeRow_(employeeId2);
    if (!currentEmp) continue;
    var currentDept = currentEmp.row.Department;

    // OT only ever counts when there's a matching IN row that same day --
    // same rule the live/offline/backdated write paths already enforce (see
    // recordAttendance_'s todayShift, matchingIn). No fallback to the
    // schedule's shift when there's no matching IN: an OUT with nobody ever
    // clocked IN that day must never earn OT just because a shift happened
    // to be scheduled -- shiftByEmployeeDay only has this key when the
    // IN-row loop above actually found and processed an IN row for this
    // employee/day.
    var key = employeeId2 + '|' + day2;
    var shift = shiftByEmployeeDay.hasOwnProperty(key) ? shiftByEmployeeDay[key] : '';

    // An Event or Special day never has OT, no matter when the actual OUT
    // tap happened -- same rule as the Late fix above. Matters most for a
    // SAME-day Special Shift: unlike Event (whose live-time timestamp
    // forcing already makes minutesPastShiftEnd_ resolve to exactly 0),
    // Special keeps the real OUT tap time, so without this explicit skip a
    // genuinely late real tap would recompute real positive OT.
    var isEventDay = isNoLateNoOtShift_(shift);

    // Captured BEFORE either branch below mutates anything -- the ONLY way
    // to later tell "this row's OT is about to drop to 0" apart from "it
    // was already 0", see otRegressions above.
    var originalOtMinutes = Number(sliceValues[j][otMinCol]) || 0;
    var originalOtQuarters = otQCol !== -1 ? (Number(sliceValues[j][otQCol]) || 0) : 0;
    var originalOtFlag = sliceValues[j][otCol];

    if (currentDept === 'Japanese') {
      var capMinutes = Number(currentEmp.row.OTMaxMinutes) || JP_OT_CAP_MINUTES;
      var otMinutes = otEligibleForDay_(currentEmp.row, shift) ? computeJapaneseOtMinutes_(shift, ts2, capMinutes) : 0;
      if (originalOtMinutes > 0 && otMinutes === 0) {
        otRegressions.push({ rowIndex: j, employeeId: employeeId2, name: currentEmp.row.Name, day: day2, department: currentDept, originalOtMinutes: originalOtMinutes, originalOtQuarters: originalOtQuarters, originalOtFlag: originalOtFlag });
      }
      sliceValues[j][otMinCol] = otMinutes;
      if (otQCol !== -1) sliceValues[j][otQCol] = 0; // clear a stale Thai-regime value left over from before a Department correction
      sliceValues[j][otCol] = otMinutes > 0;
      outRowsUpdated++;
    } else {
      // Only touch rows already flagged OT=TRUE -- that's the one
      // unambiguous signal we have that "OUT OT" was actually pressed (see
      // doc comment above). Leave OT=FALSE rows exactly as they are -- except
      // an Event day, which always forces OT off below regardless of that
      // flag, since Event days never have OT.
      var wasOt = isTrue_(sliceValues[j][otCol]);
      if (!wasOt && !isEventDay) continue;
      var currentlyOtEligible = isOtEligible_(currentEmp.row);
      var otQuarters = (currentlyOtEligible && shift && !isEventDay) ? computeThaiOtQuarters_(shift, ts2) : 0;
      if (originalOtQuarters > 0 && otQuarters === 0) {
        otRegressions.push({ rowIndex: j, employeeId: employeeId2, name: currentEmp.row.Name, day: day2, department: currentDept, originalOtMinutes: originalOtMinutes, originalOtQuarters: originalOtQuarters, originalOtFlag: originalOtFlag });
      }
      sliceValues[j][otQCol] = otQuarters;
      sliceValues[j][otMinCol] = 0; // clear a stale Japanese-regime value left over from before a Department correction
      // OT (the flag) is preserved as-is here -- NOT set from `otQuarters >
      // 0` -- same "flag vs paid amount" decoupling the write paths
      // (recordAttendance_/recordOfflineSyncedAttendance_/
      // recordBackdatedAttendance_, via resolveThaiOt_) already apply. wasOt
      // already gated entry into this branch above, so by this point OT is
      // either already TRUE (preserve it -- if the Shift was wrong when OUT
      // OT was pressed, otQuarters can still legitimately compute to 0 here
      // even on a genuinely-earned OT day, e.g. the Shift still isn't fixed
      // yet, and that must not silently erase the flag a second time) or
      // this is an Event day (force OT off explicitly). A THIRD override:
      // if the employee is no longer OT-eligible at all (OTEligible toggled
      // off on the Employees sheet since this row was recorded), that must
      // still clear the flag -- otherwise disabling someone's OT eligibility
      // and re-running Recompute could never actually strip an existing
      // OT=TRUE record, only zero out its paid quarters.
      sliceValues[j][otCol] = (isEventDay || !currentlyOtEligible) ? false : wasOt;
      outRowsUpdated++;
    }
  }

  return {
    empty: false,
    sheet: sheet,
    minRow: minRow,
    sliceValues: sliceValues,
    cols: { shiftCol: shiftCol, lateCol: lateCol, otCol: otCol, otMinCol: otMinCol, otQCol: otQCol },
    inRowsUpdated: inRowsUpdated,
    outRowsUpdated: outRowsUpdated,
    otRegressions: otRegressions,
    shiftProtectedCount: shiftProtectedCount
  };
}

/**
 * Performs the actual sheet write for a previewRecomputeLateAndOt_ result --
 * pulled out as its own step so a caller can inspect/revert specific rows
 * in `preview.sliceValues` (see previewRecomputeLateAndOt_'s own doc
 * comment on `otRegressions`) before anything lands on the sheet. Safe to
 * call on an `empty` preview (no-op, matching the old "nothing to do"
 * short-circuit).
 */
function commitRecomputeResult_(preview) {
  if (preview.empty) return;
  if (preview.inRowsUpdated === 0 && preview.outRowsUpdated === 0) return;
  var sliceValues = preview.sliceValues;
  var cols = preview.cols;
  var numRows = sliceValues.length;
  preview.sheet.getRange(preview.minRow, cols.shiftCol + 1, numRows, 1).setValues(sliceValues.map(function (r) { return [r[cols.shiftCol]]; }));
  preview.sheet.getRange(preview.minRow, cols.lateCol + 1, numRows, 1).setValues(sliceValues.map(function (r) { return [r[cols.lateCol]]; }));
  preview.sheet.getRange(preview.minRow, cols.otCol + 1, numRows, 1).setValues(sliceValues.map(function (r) { return [r[cols.otCol]]; }));
  preview.sheet.getRange(preview.minRow, cols.otMinCol + 1, numRows, 1).setValues(sliceValues.map(function (r) { return [r[cols.otMinCol]]; }));
  if (cols.otQCol !== -1) {
    preview.sheet.getRange(preview.minRow, cols.otQCol + 1, numRows, 1).setValues(sliceValues.map(function (r) { return [r[cols.otQCol]]; }));
  }
}

/**
 * Resolves a "Schedule YYYY-MM" sheet's header row into { day: colIndex },
 * shared by every reader of that sheet's per-day columns
 * (getScheduledShiftsForMonth_, findScheduleCell_, checkCurrentSchedule_)
 * so they can't independently drift on what
 * counts as "the day N column" -- two of them once did exactly that (one
 * took the first matching header, one the last) when this coercion was
 * first added piecemeal to each call site separately.
 *
 * Coerces each header instead of requiring it to already be a JS number --
 * buildScheduleSheet_ only ever writes the header row as real numbers when
 * it FIRST creates a "Schedule YYYY-MM" sheet; every later re-run (the
 * normal path for adding a mid-month employee) only appends/re-sorts rows
 * and never rewrites the header row (see buildScheduleSheet_'s "existing"
 * branch), so a header cell that ever got reformatted/retyped as plain text
 * by a manual edit stays that way forever. A strict `typeof === 'number'`
 * check (or `headers.indexOf(dayNumber)`, which requires the same exact
 * type match) then silently drops that whole day for EVERY employee --
 * which, for anyone who already picked their own shift at the Kiosk, also
 * trips previewRecomputeLateAndOt_'s "blank schedule, leave their Kiosk pick
 * alone" skip, so a later Schedule override for that day (e.g. setting it
 * to an Event shift) never actually reaches Late/OT.
 *
 * Only coerces a header whose raw type is already `number` or `string` --
 * never `boolean`/`Date`/anything else, since e.g. `Number(true) === 1`
 * would otherwise let a stray boolean or date-typed header cell falsely
 * match day 1. First matching column wins for a given day (should never
 * actually happen on a well-formed sheet, but a duplicate/stray header
 * must resolve predictably rather than by loop order).
 */
function resolveScheduleDayColumns_(headers) {
  var dayCols = {};
  for (var c = 0; c < headers.length; c++) {
    var raw = headers[c];
    if (typeof raw !== 'number' && typeof raw !== 'string') continue;
    if (raw === '') continue;
    var n = Number(raw);
    if (isNaN(n)) continue;
    if (!(n in dayCols)) dayCols[n] = c;
  }
  return dayCols;
}

/**
 * Reads a whole "Schedule YYYY-MM" sheet once and returns
 * { [employeeId]: { [dayOfMonth]: shift } }, or {} if that month's Schedule
 * sheet doesn't exist. Same lookup semantics as getScheduledShift_ (which
 * re-reads the sheet on every call -- fine for one-off lookups like a live
 * check-in/out, but not for recomputing hundreds of rows in a loop).
 */
function getScheduledShiftsForMonth_(year, month) {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheetName = 'Schedule ' + year + '-' + (month < 10 ? '0' + month : String(month));
  var sheet = ss.getSheetByName(sheetName);
  if (!sheet) return {};

  var values = sheet.getDataRange().getValues();
  var headers = values[0];
  var idCol = headers.indexOf('EmployeeID');
  if (idCol === -1) return {};

  var dayCols = resolveScheduleDayColumns_(headers);

  var result = {};
  for (var i = 1; i < values.length; i++) {
    var employeeId = String(values[i][idCol]);
    var byDay = {};
    for (var day in dayCols) {
      byDay[day] = String(values[i][dayCols[day]] || '').trim();
    }
    result[employeeId] = byDay;
  }
  return result;
}

/**
 * Reads a whole "Salary YYYY-MM" sheet once and returns
 * { [employeeId]: salaryNumber }, or {} if that month's Salary sheet
 * doesn't exist -- same "no sheet for this month = no data" contract as
 * getScheduledShiftsForMonth_ just above. An employee with no row, a blank
 * cell, or a non-numeric/zero/negative value simply has no key in the
 * returned map -- computeOtPay_ (Report.gs) treats a missing salaryForMonth
 * as "not eligible for OT pay this month" (returns '', not 0), which is the
 * deliberate, correct behavior here, not a bug to guard against: a month
 * nobody ever filled in a salary for genuinely has no rate to price OT at.
 *
 * preloadedValues (optional, added 2026-11-14): the sheet's own
 * getDataRange().getValues() result, already in hand -- lets
 * getSalaryAndOtEligibilityForMonth_ (below) read this sheet ONCE and
 * reuse this function's exact parsing for the Salary half, rather than
 * either reading the sheet twice (once per function) or hand-duplicating
 * this parsing logic a second time just to avoid that. Every other call
 * site omits this and gets the original single-read behavior unchanged.
 */
function getSalaryForMonth_(year, month, preloadedValues) {
  var values = preloadedValues;
  if (!values) {
    var ss = SpreadsheetApp.getActiveSpreadsheet();
    var sheetName = 'Salary ' + year + '-' + (month < 10 ? '0' + month : String(month));
    var sheet = ss.getSheetByName(sheetName);
    if (!sheet) return {};
    values = sheet.getDataRange().getValues();
  }
  var headers = values[0];
  var idCol = headers.indexOf('EmployeeID');
  var salaryCol = headers.indexOf('Salary');
  if (idCol === -1 || salaryCol === -1) return {};

  var result = {};
  for (var i = 1; i < values.length; i++) {
    var employeeId = String(values[i][idCol]);
    // Tolerates a comma-formatted value ("20,000") even though
    // buildSalarySheet_ (Report.gs) formats the column as a plain number --
    // an admin could still paste/type it in with commas by hand.
    var salary = Number(String(values[i][salaryCol] == null ? '' : values[i][salaryCol]).replace(/,/g, '').trim());
    if (salary > 0) result[employeeId] = salary;
  }
  return result;
}

/**
 * Reads the same "Salary YYYY-MM" sheet's "OT Eligible" column and returns
 * { [employeeId]: boolean } -- the per-month override that zeroes an
 * employee's OT for one specific month everywhere it's aggregated
 * (Summary tab, Dashboard, Print Employee Report PDF, Kiosk My Schedule),
 * see getEffectiveMonthTotals_/getEffectiveYearTotals_ (HistoricalSummary.gs)
 * for how it's applied. A SEPARATE function from getSalaryForMonth_ above,
 * deliberately -- that function's bare-number return shape already has
 * several call sites consuming it directly as a number, and reshaping it
 * into something richer would touch all of them for no reason.
 *
 * "Blank/missing means eligible" -- same convention as isOtEligible_
 * above, extended to three distinct missing cases that must all resolve
 * to true, never false: no "Salary YYYY-MM" sheet at all for this month,
 * a sheet that predates this column (built before this feature existed,
 * not yet migrated by re-running "Create/Update Schedule + Salary Sheet"),
 * and an employee with no row on an otherwise-existing sheet. Only an
 * explicit FALSE (boolean or the literal text) ever excludes an
 * employee/month from the returned map.
 *
 * preloadedValues (optional, added 2026-11-14): same purpose as
 * getSalaryForMonth_'s own identical parameter -- see its doc comment.
 */
function getOtEligibilityForMonth_(year, month, preloadedValues) {
  var values = preloadedValues;
  if (!values) {
    var ss = SpreadsheetApp.getActiveSpreadsheet();
    var sheetName = 'Salary ' + year + '-' + (month < 10 ? '0' + month : String(month));
    var sheet = ss.getSheetByName(sheetName);
    if (!sheet) return {};
    values = sheet.getDataRange().getValues();
  }
  var headers = values[0];
  var idCol = headers.indexOf('EmployeeID');
  var eligibleCol = headers.indexOf('OT Eligible'); // -1 on a sheet not yet migrated -- every employee defaults to eligible below
  if (idCol === -1) return {};

  var result = {};
  for (var i = 1; i < values.length; i++) {
    var employeeId = String(values[i][idCol]);
    var raw = eligibleCol === -1 ? '' : values[i][eligibleCol];
    result[employeeId] = raw !== false && raw !== 'FALSE';
  }
  return result;
}

/**
 * Combines getSalaryForMonth_ and getOtEligibilityForMonth_'s own reads
 * into one -- added 2026-11-14 for the 3 Kiosk handlers
 * (handleKioskMyAttendance_/handleKioskMyAttendanceBulk_/
 * handleKioskScheduleSyncAll_), which all now need Salary AND OT Eligible
 * from the same "Salary YYYY-MM" sheet (the latter already for its
 * existing OT-zeroing override, the former newly for
 * computeUnpaidLeaveDeduction_'s salary figure) -- calling both of those
 * functions separately would read that same sheet twice per month, and
 * handleKioskMyAttendanceBulk_ already loops this per month
 * (MY_ATTENDANCE_BULK_MONTHS times) on every single Kiosk PIN login.
 *
 * Reads the sheet exactly once here, then calls getSalaryForMonth_/
 * getOtEligibilityForMonth_ themselves with that same `values` via their
 * own preloadedValues parameter -- NOT a second, hand-duplicated copy of
 * their parsing logic (an earlier version of this function was exactly
 * that, flagged in review as a real future-drift risk: a parsing change
 * to either of those two could land there and silently miss this copy).
 * This gets both "read the sheet once" and "one parsing implementation"
 * at the same time. Those two functions stay separate otherwise, for
 * their own other call sites (Report.gs's writeMonthlySummaryData_/
 * writeYearlySummaryData_ etc., which only ever need one or the other) --
 * see getOtEligibilityForMonth_'s own doc comment for why reshaping
 * either of them would touch call sites that don't need this.
 */
function getSalaryAndOtEligibilityForMonth_(year, month) {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheetName = 'Salary ' + year + '-' + (month < 10 ? '0' + month : String(month));
  var sheet = ss.getSheetByName(sheetName);
  if (!sheet) return { salary: {}, eligible: {} };

  var values = sheet.getDataRange().getValues();
  return {
    salary: getSalaryForMonth_(year, month, values),
    eligible: getOtEligibilityForMonth_(year, month, values)
  };
}

/**
 * Recomputes the whole month shown on whichever "Schedule YYYY-MM" tab is
 * currently open in the spreadsheet (open that tab first). Select this
 * function in the editor's toolbar dropdown and click Run. Check View > Logs
 * for a summary.
 *
 * No interactive confirm here, unlike "Recompute Late/OT for One Month" in
 * the Sheets menu (menuRecomputeLateOtOneMonth_, Menu.gs) -- this entry
 * point has never had a ui.alert-style prompt (it's meant to be run
 * unattended from the editor), so a row whose OT would drop from non-zero
 * to 0 (see previewRecomputeLateAndOt_'s own doc comment) is auto-skipped
 * and clearly logged instead of silently committed. Re-run "Recompute
 * Late/OT for One Month" from the menu if you want to force those specific
 * rows through after reviewing the log.
 */
function runRecomputeLateAndOt() {
  var activeSheet = SpreadsheetApp.getActiveSpreadsheet().getActiveSheet();
  var match = activeSheet.getName().match(/^Schedule (\d{4})-(\d{2})$/);
  if (!match) {
    Logger.log('Open the "Schedule YYYY-MM" tab you want to recompute first, then run this again. Active tab was: ' + activeSheet.getName());
    return;
  }
  recomputeLateAndOtForMonth_(Number(match[1]), Number(match[2]), activeSheet.getName());
}

/**
 * Shared engine behind runRecomputeLateAndOt (above -- editor, active-tab-
 * driven) and runRecomputeCurrentMonthAutomatic_ (below -- daily trigger,
 * today's month) -- one implementation of the auto-skip-OT-regression
 * preview/commit/log sequence so it can't drift between the two entry
 * points the way near-identical copies have before in this codebase.
 * `protectExistingShifts` is passed straight through to
 * previewRecomputeLateAndOt_ -- see that parameter's own doc comment.
 */
function recomputeLateAndOtForMonth_(year, month, sheetNameForLog, protectExistingShifts) {
  var daysInMonth = new Date(year, month, 0).getDate();
  var preview = previewRecomputeLateAndOt_(year, month, 1, daysInMonth, protectExistingShifts);
  if (preview.otRegressions.length > 0) {
    preview.otRegressions.forEach(function (reg) {
      var oldAmount = reg.department === 'Japanese' ? reg.originalOtMinutes + ' min' : reg.originalOtQuarters + ' quarter(s)';
      Logger.log(
        'SKIPPED (would have lost OT): ' + reg.name + ', day ' + reg.day + ' -- had ' + oldAmount +
        ' OT recorded, new schedule computes 0. Left untouched. Re-run "⭐ คำนวณ Late/OT ใหม่ (เลือกเดือน)" from the แอดมินระบบเช็คชื่อ menu to force this through.'
      );
      preview.sliceValues[reg.rowIndex][preview.cols.otMinCol] = reg.originalOtMinutes;
      preview.sliceValues[reg.rowIndex][preview.cols.otCol] = reg.originalOtFlag;
      if (preview.cols.otQCol !== -1) preview.sliceValues[reg.rowIndex][preview.cols.otQCol] = reg.originalOtQuarters;
    });
  }
  commitRecomputeResult_(preview);
  // Every OTHER real recompute entry point (menuRecomputeLateOtOneMonth_ in
  // Menu.gs, recomputeLateAndOtEveryMonthOnce_ in Admin.gs) refreshes the
  // live Report/Summary tabs right after committing -- added here too (a
  // pre-existing gap in the plain editor-run runRecomputeLateAndOt, now
  // fixed for free since it shares this engine) so the Dashboard/Report
  // tab don't keep showing stale Late/OT after an unattended recompute
  // nobody manually triggered a refresh for. Both no-op safely if their
  // respective sheet doesn't exist or has no dropdowns set yet. Wrapped --
  // the sheet write above already landed either way, and a refresh failure
  // (e.g. the Report dropdown left on "All", re-reading a full year) must
  // never swallow the regression summary the caller is about to log/email;
  // losing the Report tab's freshness for one run is far less costly than
  // losing the only notification of a skipped OT regression.
  try {
    refreshLiveReportSheet_();
    refreshLiveSummarySheet_();
  } catch (e) {
    Logger.log('Could not refresh the live Report/Summary tabs after recompute: ' + e);
  }
  Logger.log(
    'Recomputed ' + sheetNameForLog + ': updated ' + preview.inRowsUpdated + ' IN row(s) (Shift/Late) and ' +
    preview.outRowsUpdated + ' OUT row(s) (OT -- Japanese: minutes, Thai/other: quarters, only where OT was already TRUE). ' +
    preview.otRegressions.length + ' row(s) skipped to avoid losing existing OT -- see above.' +
    (preview.shiftProtectedCount > 0 ? ' ' + preview.shiftProtectedCount + ' row(s) left untouched (Schedule sheet has no shift for that day yet -- see protectExistingShifts).' : '')
  );
  return preview;
}

/**
 * Runs unattended every day around 11:00 (script timezone) via a time-based
 * trigger -- see setupDailyRecomputeCurrentMonthTrigger below. Always
 * targets the CURRENT calendar month (today's date), never whichever sheet
 * tab happens to be active -- unlike runRecomputeLateAndOt, which is meant
 * for a human at the editor and reads the active tab's own name, a trigger
 * has no "active tab" a person actually chose; getActiveSheet() in a
 * trigger context would just return whatever tab was last clicked by
 * whoever last had the Sheet open, which has nothing to do with "today".
 * Same auto-skip-OT-regression safety as the interactive version -- see
 * recomputeLateAndOtForMonth_'s own doc comment. Unlike the interactive
 * version, a skip here also gets emailed (reusing HEALTH_CHECK_EMAIL from
 * HealthCheck.gs, same recipient/purpose) -- runRecomputeLateAndOt's own
 * Logger.log-only skip is fine because a human just clicked Run and can
 * check View > Logs immediately, but a skip from this unattended daily
 * trigger would otherwise repeat silently in the Executions log forever
 * with nobody watching, defeating the whole point of the auto-skip safety
 * net (it exists so a human reviews and decides, not so the issue just
 * gets ignored indefinitely). Covers BOTH otRegressions (OT about to be
 * lost) and shiftProtectedCount (Shift/Late left untouched because the
 * Schedule sheet has nothing for that day) in one combined email, since
 * both represent the same underlying "this needs a human to look" signal.
 *
 * Passes protectExistingShifts=true to recomputeLateAndOtForMonth_ (unlike
 * runRecomputeLateAndOt, which leaves it off) -- see
 * previewRecomputeLateAndOt_'s own doc comment on that parameter for the
 * full reasoning: an admin running the interactive menu item always
 * implicitly runs it AFTER "Create/Update Schedule + Salary Sheet" for that
 * month, an ordering this unattended trigger has no way to guarantee. With the
 * flag on, getScheduledShiftsForMonth_ returning {} (Schedule sheet
 * missing entirely) or a day's cell simply not filled in yet both resolve
 * the same safe way -- any row that already holds a real Shift value is
 * left alone rather than blanked, and shiftProtectedCount reflects it, so
 * there's no separate "does the sheet exist" check needed here at all.
 */
function runRecomputeCurrentMonthAutomatic_() {
  var now = new Date();
  var year = now.getFullYear();
  var month = now.getMonth() + 1;
  // Same 'Schedule ' + year + '-' + zero-padded-month construction every
  // other sheet-name call site in this file already uses (e.g.
  // getScheduledShiftsForMonth_ just above) -- not Utilities.formatDate,
  // to stay byte-for-byte consistent with the rest of the codebase rather
  // than a second, independently-implemented way to produce the same string.
  var sheetName = 'Schedule ' + year + '-' + (month < 10 ? '0' + month : String(month));
  var preview = recomputeLateAndOtForMonth_(year, month, sheetName, true);
  if (preview.otRegressions.length === 0 && preview.shiftProtectedCount === 0) return;

  var sections = [];
  if (preview.otRegressions.length > 0) {
    var otLines = preview.otRegressions.map(function (reg, i) {
      var oldAmount = reg.department === 'Japanese' ? reg.originalOtMinutes + ' min' : reg.originalOtQuarters + ' quarter(s)';
      return (i + 1) + '. ' + reg.name + ', day ' + reg.day + ' -- had ' + oldAmount + ' OT recorded, new schedule computes 0.';
    });
    sections.push(
      preview.otRegressions.length + ' OT regression(s) -- left untouched (OT was NOT cleared):\n' + otLines.join('\n')
    );
  }
  if (preview.shiftProtectedCount > 0) {
    // NOT the routine "schedule hasn't caught up with this employee's own
    // Kiosk pick yet" case -- isGeneralProtected (previewRecomputeLateAndOt_)
    // deliberately excludes that one (isShiftPickedProtected covers it,
    // silently, every single day, by design). Reaching shiftProtectedCount
    // at all means an admin-backdated or legacy row's Shift wasn't written
    // through the normal Kiosk pick, which genuinely does warrant a look --
    // worded accordingly, not as a routine/dismissable count.
    sections.push(
      preview.shiftProtectedCount + ' row(s) already had a Shift recorded (not from an employee\'s own Kiosk pick -- likely an admin-backdated or older entry) but the Schedule sheet (' + sheetName +
      ') has no shift for that day -- left untouched rather than blanked. Fill in that day on the Schedule sheet, or check whether the row\'s Shift value is correct as-is.'
    );
  }
  var subject = 'Attendance: auto-recompute for ' + sheetName + ' needs a look';
  var body =
    sections.join('\n\n') +
    (preview.otRegressions.length > 0
      ? '\n\nOpen the sheet and run แอดมินระบบเช็คชื่อ > ⭐ คำนวณ Late/OT ใหม่ (เลือกเดือน) for ' + sheetName + ' if you want to force the OT regression(s) above through after reviewing them.'
      : '');
  MailApp.sendEmail(HEALTH_CHECK_EMAIL, subject, body);
}

/**
 * One-off: installs a daily trigger that recomputes Late/OT for the CURRENT
 * month automatically every day around 11:00 (same engine as "Recompute
 * Late/OT for One Month" in the Sheets menu, auto-skip version -- see
 * runRecomputeCurrentMonthAutomatic_ above). Safe to run more than once --
 * clears any existing trigger for the same function first. Run once from
 * the editor: select setupDailyRecomputeCurrentMonthTrigger in the toolbar
 * dropdown, click Run. Same pattern as setupDailyEmployeeLifecycleTrigger
 * (Admin.gs) and setupMonthlyBackupTrigger (Backup.gs) -- atHour(11) means
 * "sometime in the 11:00 hour," not an exact minute, same as those.
 */
function setupDailyRecomputeCurrentMonthTrigger() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'runRecomputeCurrentMonthAutomatic_') ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('runRecomputeCurrentMonthAutomatic_')
    .timeBased()
    .everyDays(1)
    .atHour(11)
    .create();
  Logger.log('Daily recompute trigger created -- runs every day around 11:00, recomputing Late/OT for the current calendar month.');
}

/**
 * One-off: removes the daily runRecomputeCurrentMonthAutomatic_ trigger, if
 * one exists -- same pattern as removeDailyHealthCheckTrigger (HealthCheck.gs).
 * Safe to run more than once -- does nothing if there's no trigger left to
 * remove. Run once from the editor: select
 * removeDailyRecomputeCurrentMonthTrigger in the toolbar dropdown, click
 * Run. The underlying functions (runRecomputeCurrentMonthAutomatic_,
 * recomputeLateAndOtForMonth_, protectExistingShifts) are left in place,
 * same as HealthCheck.gs's own precedent -- they just never run again
 * unattended once this trigger is gone; "Recompute Late/OT for One Month"
 * in the Sheets menu is completely unaffected either way.
 */
function removeDailyRecomputeCurrentMonthTrigger() {
  var removed = 0;
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'runRecomputeCurrentMonthAutomatic_') {
      ScriptApp.deleteTrigger(t);
      removed++;
    }
  });
  Logger.log(removed > 0 ? 'Daily auto-recompute trigger removed.' : 'No daily auto-recompute trigger was installed.');
}

/**
 * Confirms the Kiosk Exit PIN before letting the shared tablet back to the
 * Admin screen -- otherwise anyone tapping Exit on the kiosk lands straight
 * in admin tools. If no exit PIN has been set yet (KIOSK_EXIT_PIN script
 * property), exiting is left unprotected rather than locking the device out.
 */
function handleVerifyKioskExitPin_(params) {
  if (!checkApiKey_(params.apiKey)) return fail_('unauthorized', 'Invalid API key');

  var configured = getProp_('KIOSK_EXIT_PIN');
  if (!configured) return ok_({});
  if (params.pin === configured) return ok_({});
  return fail_('invalid_pin', 'Incorrect exit PIN');
}

/**
 * Core scan for findTodayInLog_ below (its only caller -- bulkShiftBreakState_
 * grew its own equivalent batched scan instead of using this, since it needs
 * every employee's answer in one pass over the log, not one call per
 * employee -- see bulkShiftBreakState_'s own doc comment). Pulled out as its
 * own function, not inlined into findTodayInLog_, so a future fix to the
 * scan itself (column lookups, tie-breaking) has one place to land instead
 * of risking a second, independently-drifting copy -- exactly how
 * findTodayInLog_'s own day-boundary assumption once went wrong unnoticed
 * (see the admin-backdated-row reasoning below, written for that incident).
 * NOT shared by findStintStartInLog_ (added 2026-10-02) -- that one needs
 * the opposite, earliest-wins tie-break for a different job entirely; see
 * its own doc comment for why.
 *
 * Deliberately does NOT special-case admin-backdated (Method
 * 'AdminBackdated', see recordBackdatedAttendance_) rows differently from a
 * live tap -- two earlier attempts at that (excluding them outright, then
 * excluding them only outside a calendar-day match) each introduced their
 * own version of the exact "shift silently looks closed when it isn't" bug
 * this whole round exists to eliminate: a genuine overnight admin-backdated
 * IN (forgot to tap this morning, admin fills it in before that shift ends)
 * would get wrongly excluded the moment the calendar day rolled over, same
 * as findTodayInLog_'s original bug. The only bound that can't have that
 * failure mode is the SAME one already applied to every other IN row here
 * (`isValidTimestamp` -- same-day, via findTodayInLog_'s own predicate): if
 * a backdated entry is recent enough to pass that bound, a live tap at the
 * identical timestamp would count too, so there's no consistent way to
 * treat them differently without resurrecting a day/hour-boundary edge
 * case. The accepted narrow residual risk (an admin bulk-catches-up a
 * day-old forgotten punch with no OUT, and no more recent real IN exists
 * yet, briefly making the Kiosk show that employee as still on the old
 * shift) is judged strictly less harmful than the alternative -- wrongly
 * blocking a currently-working employee from Break/OUT outright, which is
 * the literal incident this fix was written for -- and self-corrects on
 * their next real tap either way.
 */
function findMostRecentInLogWhere_(employeeId, log, isValidTimestamp) {
  var idCol = log.headers.indexOf('EmployeeID');
  var tsCol = log.headers.indexOf('Timestamp');
  var typeCol = log.headers.indexOf('Type');
  var shiftCol = log.headers.indexOf('Shift');

  var found = null;
  for (var i = 0; i < log.rows.length; i++) {
    if (String(log.rows[i][idCol]) !== String(employeeId)) continue;
    if (log.rows[i][typeCol] !== 'IN') continue;
    var ts = new Date(log.rows[i][tsCol]);
    if (!isValidTimestamp(ts)) continue;
    if (!found || ts > found.timestamp) {
      found = { timestamp: ts, shift: shiftCol !== -1 ? String(log.rows[i][shiftCol] || '') : '' };
    }
  }
  return found;
}

/** Finds today's most recent IN row for an employee. Returns {timestamp, shift} or null. Pass a pre-fetched `log` (see getRecentAttendanceLog_) to avoid re-reading the sheet. Includes admin-backdated entries -- day-specific reporting callers want the real historical IN either way, and see findMostRecentInLogWhere_'s own doc comment for why treating them differently here isn't safe anyway. Used only by isOnShiftToday_ (its own doc comment explains why THAT caller specifically wants most-recent, not findStintStartInLog_'s earliest -- the two are not interchangeable). */
function findTodayInLog_(employeeId, now, log) {
  log = log || getRecentAttendanceLog_();
  return findMostRecentInLogWhere_(
    employeeId,
    log,
    function (ts) { return isSameDay_(ts, now); }
  );
}

/**
 * Finds the IN that opened the CURRENT, still-open stint as of `now` for
 * pairing against an OUT's DurationMinutes/OT math -- the earliest IN today
 * AFTER the most recent OUT before `now` (or the earliest IN of the day at
 * all, if no OUT precedes it). Returns {timestamp, shift} or null. Pass a
 * pre-fetched `log` (see getRecentAttendanceLog_) to avoid re-reading the
 * sheet. Includes admin-backdated entries, same reasoning as
 * findMostRecentInLogWhere_'s own doc comment.
 *
 * NEITHER simply "most recent IN" NOR simply "earliest IN of the day" is
 * correct here once a same-day duplicate/mis-tapped IN is no longer
 * rejected (2026-10-02 -- see recordAttendance_/
 * recordOfflineSyncedAttendance_'s own comments):
 *  - "Most recent IN" (findTodayInLog_ -- correct for ITS OWN callers,
 *    see its own doc comment) breaks the moment a mis-tapped IN lands
 *    AFTER the real one with no OUT between them: the OUT would pair with
 *    the mis-tap, producing a tiny/wrong duration.
 *  - "Earliest IN of the whole day" (this function's own first version,
 *    caught in review before shipping) breaks the moment a LEGITIMATE
 *    same-day clock-out-and-back-in has already happened (a real lunch
 *    OUT/IN, an explicitly anticipated pattern -- see
 *    DAILY_BREAK_BUDGET_MINUTES' own comment): the day's FINAL OUT would
 *    wrongly pair against the MORNING's IN, inflating duration by the
 *    whole lunch gap.
 * Walking back to the most recent REAL OUT first, then taking the earliest
 * IN after it, handles both at once: a stray duplicate IN sitting inside an
 * already-open stint is ignored (the stint's own original IN still wins),
 * while a genuinely new stint (opened after a real OUT) is still correctly
 * recognized as its own pairing. Accepted edge case: two INs both landing
 * before any OUT exists yet today, with no way to know which was the "real"
 * one and which was a mistake (e.g. a duplicate right after returning from
 * lunch, before a genuine re-entry) -- earliest-of-the-two wins, erring
 * toward not shortchanging the employee's recorded hours rather than
 * undercounting them.
 *
 * Both scans also require the candidate row be strictly BEFORE `now` --
 * not just "today" -- since rows can land out of chronological order (an
 * offline-queued tap syncing later, an admin backdating entries out of
 * sequence). Without that bound, an IN written AFTER this OUT's own
 * timestamp could still get picked as its pairing, producing a negative
 * DurationMinutes.
 */
function findStintStartInLog_(employeeId, now, log) {
  log = log || getRecentAttendanceLog_();
  var idCol = log.headers.indexOf('EmployeeID');
  var tsCol = log.headers.indexOf('Timestamp');
  var typeCol = log.headers.indexOf('Type');
  var shiftCol = log.headers.indexOf('Shift');

  var mostRecentOutTs = null;
  for (var i = 0; i < log.rows.length; i++) {
    if (String(log.rows[i][idCol]) !== String(employeeId)) continue;
    if (log.rows[i][typeCol] !== 'OUT') continue;
    var outTs = new Date(log.rows[i][tsCol]);
    if (!isSameDay_(outTs, now)) continue;
    if (outTs.getTime() >= now.getTime()) continue; // only an OUT strictly before this pairing's own reference time counts as closing a prior stint
    if (!mostRecentOutTs || outTs.getTime() > mostRecentOutTs.getTime()) mostRecentOutTs = outTs;
  }

  var found = null;
  for (var j = 0; j < log.rows.length; j++) {
    if (String(log.rows[j][idCol]) !== String(employeeId)) continue;
    if (log.rows[j][typeCol] !== 'IN') continue;
    var ts = new Date(log.rows[j][tsCol]);
    if (!isSameDay_(ts, now)) continue;
    if (ts.getTime() >= now.getTime()) continue; // can't be the IN that opened THIS OUT's stint if it didn't even happen before this OUT -- matters once rows can land out of chronological order (offline sync, admin backdating out of sequence)
    if (mostRecentOutTs && ts.getTime() <= mostRecentOutTs.getTime()) continue; // belongs to an already-closed earlier stint
    if (!found || ts.getTime() < found.timestamp.getTime()) {
      found = { timestamp: ts, shift: shiftCol !== -1 ? String(log.rows[j][shiftCol] || '') : '' };
    }
  }
  return found;
}

/**
 * Reads AttendanceLog once and returns the set of EmployeeIDs (string keys)
 * who have at least one row of `type` ('IN' or 'OUT') on `date`. Use instead
 * of calling findLogEntryForDate_ inside a loop over many employees -- that
 * helper re-reads the whole AttendanceLog sheet on every single call, which
 * is fine for a one-off lookup but not for checking dozens of employees at
 * once (see menuBulkMarkAttendance_, which calls this once for IN and once
 * for OUT -- an employee can have one without the other).
 */
function getEmployeeIdsWithTypeOnDate_(date, type) {
  var sheet = getSheet_('AttendanceLog');
  var values = sheet.getDataRange().getValues();
  var headers = values[0];
  var idCol = headers.indexOf('EmployeeID');
  var tsCol = headers.indexOf('Timestamp');
  var typeCol = headers.indexOf('Type');

  var ids = {};
  for (var i = 1; i < values.length; i++) {
    if (values[i][typeCol] !== type) continue;
    var ts = new Date(values[i][tsCol]);
    if (!isSameDay_(ts, date)) continue;
    ids[String(values[i][idCol])] = true;
  }
  return ids;
}

/**
 * Finds an employee's row for a specific type (IN or OUT) on a specific
 * date, searching the whole AttendanceLog (not just the recent window)
 * since a backdated entry can be from any point in the past. On more than
 * one matching row the same day, the MOST RECENT wins -- an arbitrary but
 * harmless choice for its only remaining callers (Menu.gs's
 * existence/warning checks, any `type`), which don't depend on which
 * specific row comes back when more than one exists, only on whether one
 * does. NOT used for OUT-side DurationMinutes/OT pairing any more (that
 * needs stint-aware matching, not a simple tie-break either way -- see
 * findStintStartInForDate_, its dedicated replacement for that job).
 */
function findLogEntryForDate_(employeeId, type, date) {
  var sheet = getSheet_('AttendanceLog');
  var values = sheet.getDataRange().getValues();
  var headers = values[0];
  var idCol = headers.indexOf('EmployeeID');
  var tsCol = headers.indexOf('Timestamp');
  var typeCol = headers.indexOf('Type');
  var shiftCol = headers.indexOf('Shift');

  var found = null;
  for (var i = 1; i < values.length; i++) {
    if (String(values[i][idCol]) !== String(employeeId)) continue;
    if (values[i][typeCol] !== type) continue;
    var ts = new Date(values[i][tsCol]);
    if (!isSameDay_(ts, date)) continue;
    if (!found || ts > found.timestamp) {
      found = { timestamp: ts, shift: shiftCol !== -1 ? String(values[i][shiftCol] || '') : '' };
    }
  }
  return found;
}

/**
 * Every OUT row for one employee on one calendar date, across the whole
 * AttendanceLog -- built for menuCancelOtForOneDay_ (Menu.gs), which needs
 * two things findLogEntryForDate_ deliberately doesn't give a caller: the
 * sheet row index itself (to write the correction back), and EVERY matching
 * row rather than silently resolving to just the most recent one, so the
 * admin can be told when more than one OUT exists that day instead of
 * guessing which one actually "counts". aggregateMonthLogs_ (Report.gs)
 * always takes whichever OUT row has the latest timestamp that day as the
 * one that feeds Summary/Dashboard/Kiosk My Schedule -- sorting by
 * timestamp here (not returning in sheet order) lets the caller find that
 * same row the same way, without duplicating that rule in two places.
 */
function findAllOutRowsForDate_(employeeId, date) {
  var sheet = getSheet_('AttendanceLog');
  var values = sheet.getDataRange().getValues();
  var headers = values[0];
  var idCol = headers.indexOf('EmployeeID');
  var deptCol = headers.indexOf('Department');
  var tsCol = headers.indexOf('Timestamp');
  var typeCol = headers.indexOf('Type');
  var otCol = headers.indexOf('OT');
  var otMinutesCol = headers.indexOf('OTMinutes');
  var otQuartersCol = headers.indexOf('OTQuarters');

  var result = [];
  for (var i = 1; i < values.length; i++) {
    if (String(values[i][idCol]) !== String(employeeId)) continue;
    if (values[i][typeCol] !== 'OUT') continue;
    var ts = new Date(values[i][tsCol]);
    if (!isSameDay_(ts, date)) continue;
    result.push({
      rowIndex: i + 1, // 1-based sheet row -- values[] is 0-based and values[0] is the header row, so row i (0-based) is sheet row i+1
      timestamp: ts,
      department: String(values[i][deptCol] || ''),
      ot: isTrue_(values[i][otCol]),
      otMinutes: otMinutesCol !== -1 ? values[i][otMinutesCol] : '',
      otQuarters: otQuartersCol !== -1 ? values[i][otQuartersCol] : ''
    });
  }
  result.sort(function (a, b) { return b.timestamp.getTime() - a.timestamp.getTime(); });
  return result;
}

/**
 * Cancels OT on one specific AttendanceLog OUT row -- the fix for an
 * accidental "OUT OT" kiosk tap on a day that should carry no OT at all
 * (menuCancelOtForOneDay_, Menu.gs). Sets OT to FALSE and zeroes
 * whichever of OTMinutes/OTQuarters actually holds a real (nonzero/non-
 * blank) value on THIS row, read directly off the row itself rather than
 * inferred from a department -- no longer takes a department parameter
 * at all (real review catch, 2026-11-14: this used to branch on
 * `department === 'Japanese'`, taking either the row's own frozen
 * AttendanceLog.Department or the employee's current Employees.Department
 * as a proxy for "which column was this row written with" -- both are
 * genuinely the wrong tool for that job for a transferred employee
 * (frozen stays right only until syncAttendanceLogDepartments_ is next
 * run; current is right only until the employee transfers departments),
 * and arguing over which proxy to trust was solving the wrong problem --
 * the row's own two OT columns already say, unambiguously, which one was
 * actually populated). Leaves whichever column is already blank/0
 * untouched, rather than writing a stray 0 into a column that was never
 * part of that row's own write pattern. rowIndex is 1-based, matching
 * sheet.getRange's own convention (see findAllOutRowsForDate_, this
 * function's only source of a rowIndex).
 */
function cancelOtOnLogRow_(rowIndex) {
  var sheet = getSheet_('AttendanceLog');
  var headers = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];
  var otCol = headers.indexOf('OT') + 1;
  var otMinutesCol = headers.indexOf('OTMinutes') + 1;
  var otQuartersCol = headers.indexOf('OTQuarters') + 1;

  if (otCol > 0) sheet.getRange(rowIndex, otCol).setValue(false);
  if (otMinutesCol > 0 && Number(sheet.getRange(rowIndex, otMinutesCol).getValue()) > 0) {
    sheet.getRange(rowIndex, otMinutesCol).setValue(0);
  }
  if (otQuartersCol > 0 && Number(sheet.getRange(rowIndex, otQuartersCol).getValue()) > 0) {
    sheet.getRange(rowIndex, otQuartersCol).setValue(0);
  }
}

/**
 * The inverse of cancelOtOnLogRow_ above -- the fix for a Thai employee
 * who forgot to tap "OUT OT" and tapped plain OUT instead, despite
 * genuinely working OT that day (menuConvertOutToOutOtForOneDay_,
 * Menu.gs). Sets OT to TRUE and writes the given otQuarters -- the
 * caller (menuConvertOutToOutOtForOneDay_) has already computed that
 * figure via the exact same resolveThaiOt_ a real OUT OT tap uses, fed
 * the day's real shift (off the matching IN row, same as a real tap
 * resolves it) and the row's own existing OUT timestamp, so this is
 * never a fabricated number.
 *
 * Thai-only, unlike cancelOtOnLogRow_ -- no department branch here,
 * because menuConvertOutToOutOtForOneDay_ already rejects a Japanese
 * target before ever calling this (Japanese OT is always auto-computed
 * at tap time regardless of which OUT button was pressed, so there is
 * no "forgot to tap OUT OT" case for Japanese to fix -- see that menu
 * function's own doc comment). OTMinutes is deliberately left untouched
 * (stays blank) -- same column-asymmetry convention cancelOtOnLogRow_
 * follows, just one-directional here since the other department never
 * reaches this function. rowIndex is 1-based, matching sheet.getRange's
 * own convention (see findAllOutRowsForDate_, this function's only
 * source of a rowIndex).
 */
function convertOutToOutOtOnLogRow_(rowIndex, otQuarters) {
  var sheet = getSheet_('AttendanceLog');
  var headers = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];
  var otCol = headers.indexOf('OT') + 1;
  var otQuartersCol = headers.indexOf('OTQuarters') + 1;

  if (otCol > 0) sheet.getRange(rowIndex, otCol).setValue(true);
  if (otQuartersCol > 0) sheet.getRange(rowIndex, otQuartersCol).setValue(otQuarters);
}

/**
 * Like findStintStartInLog_, but for the offline-sync/backdated write paths
 * (recordOfflineSyncedAttendance_/recordBackdatedAttendance_): does its own
 * full, unbounded AttendanceLog read (same reasoning as findLogEntryForDate_'s
 * own doc comment -- a queued offline tap or a deliberate historical
 * backfill can target any day in the past, not just within the "recent"
 * bounded window getRecentAttendanceLog_ covers) instead of taking a
 * pre-fetched `log`. See findStintStartInLog_'s own doc comment for the full
 * "why not most-recent, why not earliest-of-the-whole-day" reasoning --
 * identical here, just sourced from a full sheet scan instead of a bounded
 * one.
 */
function findStintStartInForDate_(employeeId, date) {
  var sheet = getSheet_('AttendanceLog');
  var values = sheet.getDataRange().getValues();
  var headers = values[0];
  var idCol = headers.indexOf('EmployeeID');
  var tsCol = headers.indexOf('Timestamp');
  var typeCol = headers.indexOf('Type');
  var shiftCol = headers.indexOf('Shift');

  var mostRecentOutTs = null;
  for (var i = 1; i < values.length; i++) {
    if (String(values[i][idCol]) !== String(employeeId)) continue;
    if (values[i][typeCol] !== 'OUT') continue;
    var outTs = new Date(values[i][tsCol]);
    if (!isSameDay_(outTs, date)) continue;
    if (outTs.getTime() >= date.getTime()) continue;
    if (!mostRecentOutTs || outTs.getTime() > mostRecentOutTs.getTime()) mostRecentOutTs = outTs;
  }

  var found = null;
  for (var j = 1; j < values.length; j++) {
    if (String(values[j][idCol]) !== String(employeeId)) continue;
    if (values[j][typeCol] !== 'IN') continue;
    var ts = new Date(values[j][tsCol]);
    if (!isSameDay_(ts, date)) continue;
    if (ts.getTime() >= date.getTime()) continue; // can't be the IN that opened THIS OUT's stint if it didn't even happen before this OUT -- a real possibility here specifically: an offline-queued tap synced out of chronological order, or an admin backdating entries out of sequence (see menuAddBackdatedAttendance_/menuFillMissedPunches_ in Menu.gs)
    if (mostRecentOutTs && ts.getTime() <= mostRecentOutTs.getTime()) continue;
    if (!found || ts.getTime() < found.timestamp.getTime()) {
      found = { timestamp: ts, shift: shiftCol !== -1 ? String(values[j][shiftCol] || '') : '' };
    }
  }
  return found;
}

/**
 * Admin backfill for a missed IN or OUT (e.g. someone forgot to tap the
 * kiosk). Computes Shift/Late (IN) or Duration/OT (OUT) the exact same way a
 * live Kiosk check-in would, then appends the row. Skips the duplicate-guard
 * from recordAttendance_ -- that guard exists to catch accidental rapid
 * double-taps in real time, which isn't relevant to a deliberate historical
 * entry -- and searches the full log rather than the recent window, since the
 * day being backfilled could be from any point in the past.
 *
 * `precomputedShift`, if passed (a string, possibly ''), is used instead of
 * calling getScheduledShift_ -- that helper re-reads the whole Schedule
 * sheet on every call, fine for this function's normal single-call use (see
 * menuAddBackdatedAttendance_) but not when a caller is looping over many
 * employees at once (see menuBulkMarkAttendance_, which already has each
 * employee's shift from a single batch read). Omit it (undefined) to keep
 * the old single-lookup behavior.
 */
function recordBackdatedAttendance_(employeeId, type, timestamp, ot, precomputedShift) {
  var found = findEmployeeRow_(employeeId);
  if (!found) throw new Error('Employee not found: ' + employeeId);
  var emp = found.row;

  var shiftForRow = '';
  var late = '';
  var durationMinutes = '';
  var otForRow = '';
  var otMinutesForRow = '';
  var otQuartersForRow = '';
  var recordedTimestamp = timestamp; // overridden below for "Event" shifts -- see eventShiftOverrideTimestamp_. Not reassigning the `timestamp` param itself so callers' own logging of what was typed stays accurate.

  if (type === 'IN') {
    var scheduledShift = precomputedShift !== undefined ? precomputedShift : getScheduledShift_(employeeId, timestamp);
    if (scheduledShift) {
      shiftForRow = scheduledShift;
      recordedTimestamp = eventShiftOverrideTimestamp_(scheduledShift, timestamp, 'IN');
      // lateForScheduledShift_ (not a raw isLate_ call) -- this backdated/
      // bulk-entry path has no live "shift" param concept to special-case
      // the way the Kiosk path used to, so a day scheduled "Special ..."
      // (e.g. the admin's "Special 8:30-17:30" dropdown pick) used to get a
      // real isLate_() check here, the same bug resolveSpecialOrPickedShift_
      // used to have -- see lateForScheduledShift_'s own doc comment.
      late = lateForScheduledShift_(scheduledShift, recordedTimestamp);
    }
  } else {
    var matchingIn = findStintStartInForDate_(employeeId, timestamp);
    var todayShift = matchingIn ? matchingIn.shift : '';
    recordedTimestamp = eventShiftOverrideTimestamp_(todayShift, timestamp, 'OUT');
    if (matchingIn) {
      durationMinutes = Math.round((recordedTimestamp.getTime() - matchingIn.timestamp.getTime()) / 60000);
    }

    // otEligibleForDay_ folds in the shift-known and Event/Special-exemption
    // checks -- an earlier version of this line was isOtEligible_(emp)
    // alone, which meant a Japanese employee backdated on an Event/Special
    // day could still get real, non-zero computeJapaneseOtMinutes_ output
    // (it happily parses "Event Full Day 8:00-17:00"'s embedded time), contradicting
    // the "Event/Special never has OT" rule.
    var todayOtEligible = otEligibleForDay_(emp, todayShift);
    if (emp.Department === 'Japanese') {
      var capMinutes = Number(emp.OTMaxMinutes) || JP_OT_CAP_MINUTES;
      otMinutesForRow = todayOtEligible ? computeJapaneseOtMinutes_(todayShift, recordedTimestamp, capMinutes) : 0;
      otForRow = otMinutesForRow > 0;
    } else {
      var thaiOt = resolveThaiOt_(emp, ot, todayShift, recordedTimestamp);
      otForRow = thaiOt.ot;
      otQuartersForRow = thaiOt.otQuarters;
    }
  }

  appendRow_('AttendanceLog', {
    Timestamp: recordedTimestamp,
    EmployeeID: emp.EmployeeID,
    Name: emp.Name,
    Department: emp.Department,
    Type: type,
    Method: 'AdminBackdated',
    RawScanValue: '',
    DurationMinutes: durationMinutes,
    Shift: shiftForRow,
    Late: late,
    OT: otForRow,
    OTMinutes: otMinutesForRow,
    OTQuarters: otQuartersForRow
  });

  return {
    name: emp.Name,
    department: emp.Department,
    shift: shiftForRow,
    late: late,
    durationMinutes: durationMinutes,
    otMinutes: otMinutesForRow,
    otQuarters: otQuartersForRow
  };
}

/** Finds an AttendanceLog row by its client-generated ClientId (full-sheet search). Returns { timestamp } or null. */
function findLogEntryByClientId_(clientId) {
  var sheet = getSheet_('AttendanceLog');
  var values = sheet.getDataRange().getValues();
  var headers = values[0];
  var clientIdCol = headers.indexOf('ClientId');
  if (clientIdCol === -1) return null;
  var tsCol = headers.indexOf('Timestamp');

  for (var i = 1; i < values.length; i++) {
    if (String(values[i][clientIdCol]) === String(clientId)) {
      return { timestamp: new Date(values[i][tsCol]) };
    }
  }
  return null;
}

/**
 * Records a kiosk check-in/out that happened while the tablet was offline,
 * using the ORIGINAL timestamp captured on the device at the moment of the
 * tap (not the time the sync request eventually reaches the server) --
 * Shift/Late/Duration/OT are computed the same way a live check-in would,
 * just backdated to that real moment.
 *
 * Idempotent by clientId: the app generates one id per queued attempt and
 * keeps retrying the same id until the server confirms it, so a sync that
 * "succeeded but the response got lost" and gets retried never creates a
 * second row -- this function just returns the already-recorded result
 * instead of writing again.
 */
function recordOfflineSyncedAttendance_(employeeId, type, timestamp, ot, clientId, punchBranch, shift, specialShiftSpansNextDay) {
  // Unconditional (unlike recordAttendance_'s conditional check against
  // log.headers -- that one's on the tight-timeout live path, this one
  // isn't) -- ClientId already needed this same unconditional call before
  // PunchBranch/ShiftPicked existed, so no extra cost is introduced by
  // adding them here too. Must run before
  // findLogEntryByClientId_/getRecentAttendanceLog_ below, since
  // appendRow_ further down (no explicit headers arg) re-reads the header
  // row fresh at write time, but findLogEntryByClientId_ needs the
  // ClientId column to already exist to find anything by it.
  ensureColumns_('AttendanceLog', ['ClientId', 'PunchBranch', 'ShiftPicked']);

  var existing = findLogEntryByClientId_(clientId);
  if (existing) {
    var found = findEmployeeRow_(employeeId);
    return { alreadySynced: true, name: found ? found.row.Name : employeeId };
  }

  var found = findEmployeeRow_(employeeId);
  if (!found) throw new Error('Employee not found: ' + employeeId);
  var emp = found.row;

  // Same 60s duplicate guard as the online path (recordAttendance_). The
  // offline queue itself has no such protection (enqueueCheckin never blocks
  // a second accidental tap), so without this, two queued taps a few seconds
  // apart -- e.g. someone unsure the first one registered, since offline
  // mode shows no instant Late/OT confirmation -- both land as real rows
  // once synced. Compared against the queued tap's own timestamp, not
  // "now" (which is meaningless here, sync can happen minutes later).
  // sameTypeOnly (not ignoreTypes) -- same fix/reasoning as recordAttendance_'s
  // own identical guard (see its comment) -- ignoreTypes only excluded Break
  // from blocking a genuine IN/OUT tap, but still wrongly compared against
  // any OTHER IN/OUT type too, rejecting a real correction (e.g. a mis-
  // tapped OUT immediately followed by the real IN) as a false duplicate.
  // Matches recordOfflineSyncedBreak_'s own already-correct guard (line
  // ~2868) -- only a genuine same-type double-tap should ever be a duplicate.
  var log = getRecentAttendanceLog_();
  var lastLog = findLastLogForEmployee_(employeeId, log);
  if (isWithinDuplicateGuard_(lastLog, timestamp, { sameTypeOnly: true, type: type })) {
    return { duplicate: true, name: emp.Name };
  }

  // Used to reject a second same-day IN here (already_clocked_in) -- removed
  // 2026-10-02 so a mis-tapped IN instead of OUT at day's end gets recorded
  // like any other tap instead of being silently dropped with no trace once
  // the offline queue synced it (see offlineQueue.ts's flushQueue, which used
  // to special-case this exact error). The OUT-side pairing below (via
  // findStintStartInForDate_) already pairs with whichever IN actually
  // opened the CURRENT stint, so an extra same-day IN row no longer
  // corrupts DurationMinutes/OT math.

  var punchBranchForRow = normalizePunchBranch_(punchBranch);

  var shiftForRow = '';
  var late = '';
  var durationMinutes = '';
  var otForRow = '';
  var otMinutesForRow = '';
  var otQuartersForRow = '';
  var recordedTimestamp = timestamp; // overridden below for "Event" shifts -- see eventShiftOverrideTimestamp_
  var writtenShift; // pickedShift or specialShift -- whatever the employee's own IN pick was, if anything (see the ShiftPicked column / Schedule-sheet write below) -- mirrors recordAttendance_'s identical variable
  var specialShift = ''; // set below for IN, stays empty for OUT -- kept in this outer scope so the Schedule-write call after appendRow_ can still see it

  if (type === 'IN') {
    // Same picked-shift-wins-else-fall-back-to-schedule rule as the live
    // path (recordAttendance_) -- see resolveSpecialOrPickedShift_'s own
    // comment, shared by both. Written back to the Schedule sheet dated by
    // `timestamp` (the real moment the tap happened on the device, per this
    // function's own doc comment), not whenever the sync request happens to
    // reach the server -- that's why `timestamp`, not "now", is passed as
    // the reference below.
    //
    // Special Shift support added 2026-10-06 (real incident): before this,
    // a Special Shift that ended up queued (offline from the start, or a
    // live attempt that dropped mid-request -- see KioskScreen's onConfirm)
    // synced here with its real shift string silently discarded
    // (normalizeShiftChoice_ always rejects a Special string, by design --
    // it's never on the employee's own shiftChoicesFor_ list), falling
    // through to getScheduledShift_'s admin-set schedule instead and
    // producing a wrong Late/OT.
    var resolved = resolveSpecialOrPickedShift_(emp, employeeId, shift, timestamp);
    specialShift = resolved.specialShift;
    writtenShift = resolved.writtenShift;
    if (resolved.scheduledShift) {
      shiftForRow = resolved.scheduledShift;
      recordedTimestamp = resolved.recordedTimestamp;
      late = resolved.late;
      // The actual Schedule-sheet write (writeShiftScheduleCells_) happens
      // AFTER appendRow_ below, not here -- see the comment there for why.
    }
  } else {
    var matchingIn = findStintStartInForDate_(employeeId, timestamp);
    var todayShift = matchingIn ? matchingIn.shift : '';
    recordedTimestamp = eventShiftOverrideTimestamp_(todayShift, timestamp, 'OUT');
    if (matchingIn) {
      durationMinutes = Math.round((recordedTimestamp.getTime() - matchingIn.timestamp.getTime()) / 60000);
    }

    // otEligibleForDay_ folds in the shift-known and Event/Special-exemption
    // checks -- an earlier version of this line was isOtEligible_(emp)
    // alone, which meant a Japanese employee backdated on an Event/Special
    // day could still get real, non-zero computeJapaneseOtMinutes_ output
    // (it happily parses "Event Full Day 8:00-17:00"'s embedded time), contradicting
    // the "Event/Special never has OT" rule.
    var todayOtEligible = otEligibleForDay_(emp, todayShift);
    if (emp.Department === 'Japanese') {
      var capMinutes = Number(emp.OTMaxMinutes) || JP_OT_CAP_MINUTES;
      otMinutesForRow = todayOtEligible ? computeJapaneseOtMinutes_(todayShift, recordedTimestamp, capMinutes) : 0;
      otForRow = otMinutesForRow > 0;
    } else {
      var thaiOt = resolveThaiOt_(emp, ot, todayShift, recordedTimestamp);
      otForRow = thaiOt.ot;
      otQuartersForRow = thaiOt.otQuarters;
    }
  }

  appendRow_('AttendanceLog', {
    Timestamp: recordedTimestamp,
    EmployeeID: emp.EmployeeID,
    Name: emp.Name,
    Department: emp.Department,
    Type: type,
    Method: 'KioskOfflineSync',
    RawScanValue: '',
    ClientId: clientId,
    DurationMinutes: durationMinutes,
    Shift: shiftForRow,
    Late: late,
    OT: otForRow,
    OTMinutes: otMinutesForRow,
    OTQuarters: otQuartersForRow,
    PunchBranch: punchBranchForRow,
    // True only for an IN row whose Shift came from the employee's own
    // Kiosk pick (writtenShift -- pickedShift or specialShift, set above) --
    // recomputeLateAndOt_ reads this to know it must never overwrite this
    // row's Shift/Late from the Schedule sheet; it's already correct by
    // definition, and the whole point of this feature is the Schedule sheet
    // catches up to THIS value (see writeScheduleShiftCell_), not the other
    // way around. True for a Special submission too, same as a normal pick --
    // mirrors recordAttendance_'s identical field.
    ShiftPicked: !!writtenShift
  });

  // Deliberately AFTER the AttendanceLog append above, not before: that's
  // the real record of the check-in, and it must exist unconditionally
  // regardless of whether this best-effort side effect succeeds. Writing
  // the Schedule sheet first (as an earlier version of this code did)
  // could leave the Schedule sheet showing a picked shift with no
  // AttendanceLog row and no ShiftPicked flag to back it up, if appendRow_
  // itself then failed -- a half-committed state that's structurally
  // impossible with this ordering, since a thrown appendRow_ here means
  // this line is simply never reached. writeShiftScheduleCells_ wraps its
  // own writes in try/catch, not a bare call -- see its doc comment: a
  // failure there must never be treated as the check-in having failed,
  // since by this point it hasn't. Logger.log so a failure at least leaves
  // SOME trace (View > Logs) instead of vanishing completely -- nothing
  // reads this automatically, but it's the only record if an admin ever
  // goes looking for why a Schedule cell doesn't match what was picked.
  // Dates everything off `timestamp` (the real tap time), not whenever this
  // sync request happens to reach the server -- same reasoning as every
  // other date use in this function.
  writeShiftScheduleCells_(employeeId, timestamp, writtenShift, specialShift, specialShiftSpansNextDay);

  return {
    alreadySynced: false,
    name: emp.Name,
    department: emp.Department,
    shift: shiftForRow,
    late: late,
    durationMinutes: durationMinutes,
    otMinutes: otMinutesForRow,
    otQuarters: otQuartersForRow
  };
}

/**
 * Break counterpart to recordOfflineSyncedAttendance_ -- same ClientId
 * dedupe/idempotency, but validated with currentShiftBreakState_ (must be
 * clocked in, not already clocked out, alternating BREAK_START/BREAK_END)
 * using the queued tap's own timestamp rather than "now", same reasoning as
 * recordOfflineSyncedAttendance_'s backdated Shift/Late/OT computation.
 * Returns { error, message } instead of throwing/fail_ directly so the
 * caller (handleKioskSyncOffline_) can turn it into the same fail_() shape
 * it already uses for the IN/OUT path.
 */
function recordOfflineSyncedBreak_(employeeId, type, timestamp, clientId, durationMinutes) {
  ensureColumns_('AttendanceLog', ['ClientId', 'PunchBranch', 'ShiftPicked', 'BreakPlannedMinutes']);

  var existing = findLogEntryByClientId_(clientId);
  if (existing) {
    var foundForName = findEmployeeRow_(employeeId);
    return { alreadySynced: true, name: foundForName ? foundForName.row.Name : employeeId };
  }

  var found = findEmployeeRow_(employeeId);
  if (!found) throw new Error('Employee not found: ' + employeeId);
  var emp = found.row;

  var log = getRecentAttendanceLog_();
  var state = currentShiftBreakState_(employeeId, timestamp, log);
  // See the identical comment in recordBreak_ -- same 48h-lookback reasoning applies here.
  if (!state.todayIn) return { error: 'not_clocked_in', message: 'Not clocked in' };
  // See the identical comment in recordBreak_.
  if (!state.onShift) return { error: 'already_clocked_out', message: 'Already clocked out' };
  if (type === 'BREAK_START' && state.onBreak) return { error: 'already_on_break', message: 'Already on break' };
  if (type === 'BREAK_END' && !state.onBreak) return { error: 'not_on_break', message: 'Not currently on break' };

  var lastLog = findLastLogForEmployee_(employeeId, log);
  if (isWithinDuplicateGuard_(lastLog, timestamp, { sameTypeOnly: true, type: type })) {
    return { duplicate: true, name: emp.Name };
  }

  // Same "computed from the pre-append log snapshot" reasoning as
  // recordBreak_'s own remainingMinutes -- see its comment (including why
  // discountedBreakMinutes_ applies to thisSessionMinutes here too).
  var remainingMinutes, totalMinutesUsedToday;
  if (type === 'BREAK_END') {
    var priorMinutes = sumCompletedBreakMinutesToday_(employeeId, startOfDay_(timestamp), timestamp, log);
    var thisSessionMinutes = discountedBreakMinutes_(Math.round((timestamp.getTime() - state.lastBreakTs.getTime()) / 60000));
    totalMinutesUsedToday = priorMinutes + thisSessionMinutes;
    remainingMinutes = Math.max(0, DAILY_BREAK_BUDGET_MINUTES - totalMinutesUsedToday);
  }

  appendRow_('AttendanceLog', {
    Timestamp: timestamp,
    EmployeeID: emp.EmployeeID,
    Name: emp.Name,
    Department: emp.Department,
    Type: type,
    Method: 'KioskOfflineSync',
    RawScanValue: '',
    ClientId: clientId,
    BreakPlannedMinutes: type === 'BREAK_START' ? durationMinutes : ''
  });

  return {
    alreadySynced: false, type: type, timestamp: timestamp.toISOString(), name: emp.Name,
    durationMinutes: type === 'BREAK_START' ? durationMinutes : undefined,
    remainingMinutes: remainingMinutes,
    totalMinutesUsedToday: totalMinutesUsedToday
  };
}

/**
 * Shared IN-side shift resolution for recordAttendance_ (live) and
 * recordOfflineSyncedAttendance_ (offline sync) -- the employee's own pick
 * (normalizeShiftChoice_) wins when present; a well-formed ad-hoc
 * "Special H:MM-H:MM" submission (isValidSpecialShiftSubmission_, never on
 * the employee's own shiftChoicesFor_ list by design -- see that function's
 * own comment) is considered next; otherwise falls back to the admin-filled
 * monthly schedule (getScheduledShift_). Extracted 2026-10-06 after review
 * found the two call sites had drifted into a ~25-line verbatim copy of
 * each other (including this exact branch) -- any future tweak to this
 * resolution (a new shift variant, a Late/OT rule change) now only needs to
 * land in one place.
 *
 * `referenceTimestamp` is `now` for the live path, the queued tap's own
 * original timestamp for the offline-sync path -- this function doesn't
 * care which, it just uses whichever it's given for both the schedule
 * lookup and (for a non-Special pick) the Event-shift override.
 */
function resolveSpecialOrPickedShift_(emp, employeeId, shift, referenceTimestamp) {
  var pickedShift = normalizeShiftChoice_(emp, shift);
  var specialShift = (!pickedShift && isValidSpecialShiftSubmission_(shift)) ? String(shift).trim() : '';
  var scheduledShift = pickedShift || specialShift || getScheduledShift_(employeeId, referenceTimestamp);
  var writtenShift = pickedShift || specialShift;
  var recordedTimestamp = referenceTimestamp;
  var late = '';
  if (scheduledShift) {
    recordedTimestamp = eventShiftOverrideTimestamp_(scheduledShift, referenceTimestamp, 'IN');
    // lateForScheduledShift_ (not a raw isLate_ call) -- keys off the
    // RESOLVED scheduledShift text, not just the local `specialShift` (only
    // ever truthy for a shift typed fresh into THIS request). A day
    // pre-scheduled as "Special ..." via the Schedule sheet (an admin's
    // fixed dropdown pick, e.g. "Special 8:30-17:30", or an employee's own
    // earlier free-typed pick now sitting in the sheet) falls back to
    // getScheduledShift_() above with an empty local specialShift, and used
    // to incorrectly fall through to a real isLate_() check here -- Special's
    // whole point is never computing Late against the real tap time, no
    // matter which of those two ways the shift text reached this function.
    // eventShiftOverrideTimestamp_ above is already a no-op for Special (it
    // only forces the timestamp for Event), so this doesn't change what's
    // recorded, only whether it's compared against the shift's start time
    // for Late. See lateForScheduledShift_'s own doc comment.
    late = lateForScheduledShift_(scheduledShift, recordedTimestamp);
  }
  return { scheduledShift: scheduledShift, specialShift: specialShift, writtenShift: writtenShift, recordedTimestamp: recordedTimestamp, late: late };
}

/**
 * Shared Schedule-sheet write for an IN whose shift the employee actually
 * picked (writtenShift truthy) -- shared by recordAttendance_ and
 * recordOfflineSyncedAttendance_, extracted alongside
 * resolveSpecialOrPickedShift_ for the same reason (see its own comment).
 * Deliberately takes the already-resolved writtenShift/specialShift rather
 * than re-resolving anything -- callers call resolveSpecialOrPickedShift_
 * first, append the AttendanceLog row, THEN call this. That ordering
 * matters: the real AttendanceLog record must exist unconditionally before
 * this best-effort side effect runs, so a thrown appendRow_ (this function
 * never even reached) can't leave the Schedule sheet showing a picked shift
 * with no row and no ShiftPicked flag to back it up.
 */
function writeShiftScheduleCells_(employeeId, timestamp, writtenShift, specialShift, specialShiftSpansNextDay) {
  if (!writtenShift) return;
  try { writeScheduleShiftCell_(employeeId, timestamp, writtenShift); } catch (e) {
    Logger.log('writeScheduleShiftCell_ failed for ' + employeeId + ' on ' + timestamp + ': ' + e);
  }
  // Overnight Special Shift (e.g. 22:00 today -> 06:00 tomorrow): also write
  // tomorrow's Schedule cell with the same string, so whichever day the real
  // OUT tap (or lack of one) lands on, that day's own
  // handleDashboardDaily_/buildMyAttendanceDays_ classification already sees
  // "Special ..." rather than a blank cell that would otherwise read as an
  // ordinary, un-punched workday (Absent). A separate try/catch so a failure
  // writing one day never blocks the other.
  if (specialShift && specialShiftSpansNextDay) {
    var nextDay = new Date(timestamp.getFullYear(), timestamp.getMonth(), timestamp.getDate() + 1);
    try { writeScheduleShiftCell_(employeeId, nextDay, writtenShift); } catch (e) {
      Logger.log('writeScheduleShiftCell_ (next day) failed for ' + employeeId + ' on ' + nextDay + ': ' + e);
    }
  }
}

function recordAttendance_(employeeId, method, rawScanValue, type, ot, punchBranch, shift, specialShiftSpansNextDay) {
  var found = findEmployeeRow_(employeeId);
  if (!found) return fail_('not_found', 'Employee not found');
  var emp = found.row;
  if (emp.Active !== true && emp.Active !== 'TRUE') {
    return fail_('inactive', 'Employee is not active');
  }

  var log = getRecentAttendanceLog_(); // one bounded read, shared below, instead of re-scanning the whole sheet twice
  // getRecentAttendanceLog_ already reads the header row -- check that
  // instead of unconditionally calling ensureColumns_ on every single live
  // check-in (this path is latency-sensitive, see KIOSK_TIMEOUT_MS). Only
  // pays for the extra write the first time this sheet has ever seen a
  // PunchBranch/ShiftPicked value; after that it's a free array scan on
  // data already fetched. appendHeaders (not log.headers -- see below) is
  // what appendRow_ further down actually gets.
  var appendHeaders = log.headers;
  if (log.headers.indexOf('PunchBranch') === -1 || log.headers.indexOf('ShiftPicked') === -1) {
    ensureColumns_('AttendanceLog', ['PunchBranch', 'ShiftPicked']);
    // Deliberately NOT log.headers.push(...) -- log.rows was already read
    // with the OLD column count, so every row is one shorter than headers
    // would then claim; appendHeaders = null instead, so appendRow_ falls
    // back to its own fresh header read for this one call.
    appendHeaders = null;
  }

  var lastLog = findLastLogForEmployee_(employeeId, log);
  var now = new Date();

  // sameTypeOnly (not ignoreTypes) -- real incident, 2026-10-15: ignoreTypes
  // only excluded a Break row from blocking a genuine IN/OUT tap, but still
  // compared against ANY other IN/OUT row regardless of type, so a mis-
  // tapped OUT immediately corrected with a real IN (a completely different
  // action, seconds apart) was wrongly rejected as "duplicate" -- the
  // employee's correction never reached the server, their local device
  // state was then wrong (thought they were clocked in), and the Break tap
  // they made right after failed too (not_clocked_in/already_clocked_out),
  // so NEITHER row ever showed up in AttendanceLog with no clear trace of
  // why. sameTypeOnly matches recordBreak_'s own already-correct guard
  // (line ~1045) -- only a genuine same-type double-tap (IN after IN, OUT
  // after OUT) should ever be treated as a duplicate; two different actions
  // close together are a correction, not a double-tap, and must never be
  // blocked by this guard.
  if (isWithinDuplicateGuard_(lastLog, now, { sameTypeOnly: true, type: type })) {
    return fail_('duplicate', 'Already recorded, please wait a moment before scanning again');
  }

  // A second same-day IN used to be rejected here (already_clocked_in,
  // via isOnShiftToday_) -- removed 2026-10-02. That guard existed to stop a
  // duplicate IN row from corrupting the OUT side's duration/OT math (the
  // OUT branch below used to pair with whichever IN findTodayInLog_'s
  // "most recent" tie-break happened to pick, which a later mis-tapped IN
  // would hijack), but it also meant a genuine mis-tap of IN instead of OUT
  // at day's end got silently rejected with zero trace once synced from the
  // offline queue -- the employee walks away believing they clocked out,
  // and nothing anywhere records that the tap ever happened. Fixed at the
  // root instead of re-adding the block: the OUT branch below now pairs
  // with whichever IN actually opened the CURRENT stint (findStintStartInLog_,
  // see its own doc comment), so a stray duplicate/mis-tapped IN sitting
  // after the real one can never get picked instead and corrupt that math,
  // and every tap -- mistaken or not -- always lands as a real row. A
  // resulting "two INs, one OUT" day reads clearly in AttendanceLog and is
  // exactly what Fix Mis-tapped IN After 16:00 (Menu.gs) is for.

  var punchBranchForRow = normalizePunchBranch_(punchBranch);

  var shiftForRow = '';
  var late = '';
  var durationMinutes = '';
  var otForRow = '';
  var otMinutesForRow = '';
  var otQuartersForRow = '';
  var recordedTimestamp = now; // overridden below for "Event" shifts -- see eventShiftOverrideTimestamp_
  var writtenShift; // pickedShift or specialShift -- whatever the employee's own IN pick was, if anything (see the ShiftPicked column / Schedule-sheet write below)

  var specialShift = ''; // set below for IN, stays empty for OUT -- kept in this outer scope so the Schedule-write call after appendRow_ can still see it

  if (type === 'IN') {
    // The employee's own pick, validated against their shiftChoicesFor_,
    // wins when present; falls back to the admin-filled monthly schedule
    // otherwise -- an older app build that never sends `shift`, or one
    // that sent something invalid, behaves exactly as before this feature
    // existed. See resolveSpecialOrPickedShift_'s own comment for the full
    // Special-Shift resolution this now shares with recordOfflineSyncedAttendance_.
    var resolved = resolveSpecialOrPickedShift_(emp, employeeId, shift, now);
    specialShift = resolved.specialShift;
    writtenShift = resolved.writtenShift;
    if (resolved.scheduledShift) {
      shiftForRow = resolved.scheduledShift;
      recordedTimestamp = resolved.recordedTimestamp;
      late = resolved.late;
      // The actual Schedule-sheet write (writeShiftScheduleCells_) happens
      // AFTER appendRow_ below, not here -- see the comment there for why.
    }
  } else {
    var todayIn = findStintStartInLog_(employeeId, now, log);
    var todayShift = todayIn ? todayIn.shift : '';
    recordedTimestamp = eventShiftOverrideTimestamp_(todayShift, now, 'OUT');
    if (todayIn) {
      durationMinutes = Math.round((recordedTimestamp.getTime() - todayIn.timestamp.getTime()) / 60000);
    }

    // Event's OT-skip normally falls out for free here, via
    // eventShiftOverrideTimestamp_ above forcing recordedTimestamp to the
    // shift's own exact end time (minutesPastShiftEnd_ = 0). Special
    // deliberately does NOT force the timestamp (real OUT time always), so
    // for a same-day Special Shift a genuinely late real OUT tap would
    // otherwise compute real positive OT -- isNoLateNoOtShift_ guards that
    // explicitly. (An overnight Special Shift never reaches here with a
    // truthy todayShift at all, since todayIn/todayShift only ever resolve
    // for an IN on the OUT's own calendar day -- see findStintStartInLog_.)
    var otEligible = otEligibleForDay_(emp, todayShift);
    if (emp.Department === 'Japanese') {
      // OUT and OUT OT are equivalent for Japanese -- always auto-computed.
      var capMinutes = Number(emp.OTMaxMinutes) || JP_OT_CAP_MINUTES;
      otMinutesForRow = otEligible ? computeJapaneseOtMinutes_(todayShift, recordedTimestamp, capMinutes) : 0;
      otForRow = otMinutesForRow > 0;
    } else {
      // Everyone else: only counts if they explicitly pressed OUT OT (a plain
      // OUT never earns OT, e.g. someone who just stayed chatting). See
      // resolveThaiOt_'s own doc comment for why the flag and the paid
      // amount are deliberately computed separately.
      var thaiOt = resolveThaiOt_(emp, ot, todayShift, recordedTimestamp);
      otForRow = thaiOt.ot;
      otQuartersForRow = thaiOt.otQuarters;
    }
  }

  // Shift/Late/OT/OTMinutes/OTQuarters columns are a permanent part of the
  // AttendanceLog schema at this point, so no need to check for them on every
  // single check-in/out (that's one more Sheets read on the hottest path).
  appendRow_('AttendanceLog', {
    Timestamp: recordedTimestamp,
    EmployeeID: emp.EmployeeID,
    Name: emp.Name,
    Department: emp.Department,
    Type: type,
    Method: method,
    RawScanValue: rawScanValue,
    DurationMinutes: durationMinutes,
    Shift: shiftForRow,
    Late: late,
    OT: otForRow,
    OTMinutes: otMinutesForRow,
    OTQuarters: otQuartersForRow,
    PunchBranch: punchBranchForRow,
    ShiftPicked: !!writtenShift // see the identical field in recordOfflineSyncedAttendance_ for why -- true for a Special submission too, same as a normal pick: it's the employee's own IN-time choice, not the admin schedule
  }, appendHeaders);

  // Deliberately AFTER the AttendanceLog append above, not before -- see
  // the identical ordering (and the full reasoning) in
  // recordOfflineSyncedAttendance_. See writeShiftScheduleCells_'s own
  // comment for why this is a no-op when writtenShift is empty, and for the
  // overnight-Special-Shift next-day write.
  writeShiftScheduleCells_(employeeId, now, writtenShift, specialShift, specialShiftSpansNextDay);

  return ok_({
    type: type,
    timestamp: now.toISOString(),
    name: emp.Name,
    durationMinutes: durationMinutes,
    shift: shiftForRow || undefined,
    late: type === 'IN' ? !!late : undefined,
    ot: type === 'OUT' ? !!otForRow : undefined,
    otMinutes: type === 'OUT' && otMinutesForRow !== '' ? otMinutesForRow : undefined,
    otQuarters: type === 'OUT' && otQuartersForRow !== '' ? otQuartersForRow : undefined
  });
}
