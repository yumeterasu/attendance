/**
 * Health Check: scans Employees, this month's Schedule sheet, and this
 * month's AttendanceLog for the kinds of mistakes a fat-fingered edit tends
 * to cause (typo'd Department, missing Kiosk PIN, shift typed instead of
 * picked from the dropdown, forgotten checkout, a scheduled day with no
 * check-in at all, etc.), then jumps straight to the first one found instead
 * of making you hunt for it. Also verifies -- and auto-repairs -- the tab
 * NAME and header ROW of the critical sheets (see checkAndFixCriticalSheets_,
 * checkAndFixScheduleHeaders_), since every lookup in this codebase finds
 * sheets/columns by exact name and a single fat-fingered edit there breaks
 * everything downstream. Menu: Attendance Admin > Health Check.
 */
function menuHealthCheck_() {
  var ui = SpreadsheetApp.getUi();
  // true: let a blocked Employees header mismatch (real data sitting under
  // the wrong label -- see checkAndFixCriticalSheets_'s blockReason comment)
  // ask Yes/No per column and fix it immediately on Yes, instead of only
  // ever reporting it and leaving the admin to retype the header cell by
  // hand. Safe only here, where an admin is actually watching this dialog.
  var findings = runHealthCheck_(true);

  if (findings.length === 0) {
    ui.alert('ตรวจสอบความผิดปกติของระบบ', 'No issues found. Everything checks out.', ui.ButtonSet.OK);
    return;
  }

  var lines = findings.map(function (f, i) { return (i + 1) + '. [' + f.sheetName + '] ' + f.message; });
  ui.alert('ตรวจสอบความผิดปกติของระบบ -- ' + findings.length + ' issue(s) found', lines.join('\n\n'), ui.ButtonSet.OK);

  jumpToFirstFinding_(findings);
}

/** Activates the sheet of the first navigable finding and multi-selects every finding on that same sheet. */
function jumpToFirstFinding_(findings) {
  var navigable = findings.filter(function (f) { return f.a1; })[0];
  if (!navigable) return;

  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = ss.getSheetByName(navigable.sheetName);
  if (!sheet) return;

  ss.setActiveSheet(sheet);
  var sameSheetRanges = findings
    .filter(function (f) { return f.sheetName === navigable.sheetName && f.a1; })
    .map(function (f) { return f.a1; });
  sheet.setActiveRangeList(sheet.getRangeList(sameSheetRanges));
}

// confirmBlocked (optional, defaults falsy): forwarded to
// checkAndFixCriticalSheets_ -- see that function's own doc comment. Passed
// as true only by menuHealthCheck_; runHealthCheckAndEmail_ omits it since
// it runs unattended (no admin to answer a Yes/No dialog).
function runHealthCheck_(confirmBlocked) {
  var findings = [];

  // Run first: if a critical sheet's tab name or header row got
  // fat-fingered, every check below needs to find it by exact name to run
  // at all. Fixing (or at least detecting) that first means the rest of the
  // scan runs against a working sheet instead of the whole thing crashing --
  // and, now that confirmBlocked can resolve an Employees header mismatch
  // right here, means getAllEmployees_() below already sees the corrected
  // headers too, so a confirmed fix stops the SAME run's Schedule/Attendance
  // checks from also misreading employee names as undefined.
  checkAndFixCriticalSheets_(findings, false, confirmBlocked);
  checkAndFixScheduleHeaders_(findings);
  checkAndFixSalaryHeaders_(findings);
  checkAndFixAllowancesHeaders_(findings);
  checkAndFixHistoricalSummaryHeaders_(findings);
  checkAndFixLiveReportSummaryStructure_(findings);
  checkDashboardPasswordCollision_(findings);

  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var employeesOk = !!ss.getSheetByName('Employees');
  var logOk = !!ss.getSheetByName('AttendanceLog');

  if (employeesOk) {
    var activeEmployees = getAllEmployees_().filter(function (emp) { return isTrue_(emp.Active); });
    checkEmployeesSheet_(findings);
    checkCurrentSchedule_(findings, activeEmployees);
    if (logOk) checkMissingAttendance_(findings, activeEmployees);
  }
  if (logOk) checkMissingCheckouts_(findings);

  return findings;
}

/**
 * Runs before every other admin menu command (see the guardedMenuXxx_
 * wrappers in Menu.gs) -- a cheap, header-only subset of Health Check: just
 * the 4 tab-name/header-row checks above, never the full scan's per-row
 * checks (those read the entire Employees/AttendanceLog/Schedule data and
 * would make every single menu click noticeably slower). Catches exactly the
 * class of mistake that bit us once already -- an EmployeeID header
 * accidentally cleared -- before whatever command the admin actually meant
 * to run reads that same sheet and silently misbehaves.
 *
 * Two-step by design, not detect-and-fix-in-one-pass like the full Health
 * Check: a first dry-run pass finds problems without touching the sheet, so
 * the admin can see exactly what's wrong and choose OK (fix now, then run
 * the command) or Cancel (leave it alone, don't run the command) -- rather
 * than the sheet already being changed by the time they see the alert.
 *
 * Returns true if the caller's command should proceed, false if it should
 * not run at all (either the admin cancelled, or something was found that
 * can't be auto-fixed at all -- e.g. a critical tab deleted outright, see
 * the `fixable: false` findings in checkAndFixCriticalSheets_).
 */
function preflightHeaderCheck_() {
  var ui = SpreadsheetApp.getUi();
  var findings = [];
  checkAndFixCriticalSheets_(findings, true);
  checkAndFixScheduleHeaders_(findings, true);
  checkAndFixSalaryHeaders_(findings, true);
  checkAndFixAllowancesHeaders_(findings, true);
  checkAndFixHistoricalSummaryHeaders_(findings, true);

  if (findings.length === 0) return true;

  var lines = findings.map(function (f, i) { return (i + 1) + '. [' + f.sheetName + '] ' + f.message; });
  var unfixable = findings.some(function (f) { return f.fixable === false; });

  if (unfixable) {
    ui.alert(
      'ตรวจสอบความผิดปกติของระบบ -- command cancelled',
      lines.join('\n\n') + '\n\nThis can\'t be auto-fixed. Run แอดมินระบบเช็คชื่อ > ตรวจสอบความผิดปกติของระบบ for details, fix it, then try this command again.',
      ui.ButtonSet.OK
    );
    return false;
  }

  var response = ui.alert(
    'ตรวจสอบความผิดปกติของระบบ -- found a problem',
    lines.join('\n\n') + '\n\nClick OK to fix this now and continue, or Cancel to stop without changing anything.',
    ui.ButtonSet.OK_CANCEL
  );
  if (response !== ui.Button.OK) return false;

  var fixedFindings = [];
  checkAndFixCriticalSheets_(fixedFindings);
  checkAndFixScheduleHeaders_(fixedFindings);
  checkAndFixSalaryHeaders_(fixedFindings);
  checkAndFixAllowancesHeaders_(fixedFindings);
  checkAndFixHistoricalSummaryHeaders_(fixedFindings);
  return true;
}

var HEALTH_CHECK_EMAIL = 'yumeterasu.computer@gmail.com';

/**
 * Same checks as the menu's Health Check, but silent unless something's
 * wrong -- emails a summary only when findings.length > 0. Used to run on a
 * daily timer (see removeDailyHealthCheckTrigger) -- disabled because Health
 * Check now scans/repairs Employees, AttendanceLog, and every Schedule tab
 * (see checkAndFixCriticalSheets_, checkAndFixScheduleHeaders_), and running
 * all of that automatically around 7am collided with the shift-start
 * check-in rush, slowing the Kiosk's PIN lookup down enough to time out and
 * show an error. Attendance Admin > Health Check in the menu still runs the
 * exact same checks on demand -- just no longer on an automatic schedule.
 */
function runHealthCheckAndEmail_() {
  var findings = runHealthCheck_();
  if (findings.length === 0) return;

  var lines = findings.map(function (f, i) { return (i + 1) + '. [' + f.sheetName + '] ' + f.message; });
  var subject = 'ตรวจสอบความผิดปกติของระบบเช็คชื่อ -- ' + findings.length + ' issue(s) found';
  var body = lines.join('\n\n') + '\n\nOpen the sheet and run แอดมินระบบเช็คชื่อ > ตรวจสอบความผิดปกติของระบบ to jump straight to each one.';
  MailApp.sendEmail(HEALTH_CHECK_EMAIL, subject, body);
}

/**
 * One-off: removes the daily runHealthCheckAndEmail_ trigger, if one exists.
 * Safe to run more than once -- does nothing if there's no trigger left to
 * remove. Run once from the editor: select removeDailyHealthCheckTrigger in
 * the toolbar dropdown, click Run.
 */
function removeDailyHealthCheckTrigger() {
  var removed = 0;
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'runHealthCheckAndEmail_') {
      ScriptApp.deleteTrigger(t);
      removed++;
    }
  });
  Logger.log(removed > 0 ? 'Daily Health Check trigger removed.' : 'No daily Health Check trigger was installed.');
}

/**
 * One-off: deletes any leftover "_PrintReportTemp_..." tabs -- the
 * throwaway sheet buildEmployeeReportPdfBlob_ (Report.gs) builds while
 * making one employee's PDF, always deleted again in its own finally block
 * once the export finishes. The one way it can survive is the whole
 * execution getting killed outright by Apps Script's own time limit before
 * that finally block runs (a network hiccup on the export fetch, etc.) --
 * finally blocks don't get a chance to run on a hard timeout, unlike a
 * normal thrown error. Thin wrapper around sweepOrphanedPrintReportTempSheets_
 * (Report.gs), which is also called automatically by
 * startAllEmployeesReportJob_'s stale-job recovery -- this manual entry
 * point stays for an admin who wants to sweep immediately rather than wait
 * out that 30-minute staleness window. Run once from the editor: select
 * removeOrphanedPrintReportTempSheets in the toolbar dropdown, click Run.
 */
function removeOrphanedPrintReportTempSheets() {
  var removed = sweepOrphanedPrintReportTempSheets_();
  Logger.log(removed > 0 ? removed + ' orphaned print-temp sheet(s) removed.' : 'No orphaned print-temp sheets found.');
}

/**
 * One-off: bulk-deletes every leftover continueAllEmployeesReportBatch_
 * trigger (Report.gs) -- run once from the editor (select this function in
 * the toolbar dropdown, click Run) after a run of "Print Employee Report -
 * All Employees" failed enough times to strand a pile of them as Disabled
 * (see continueAllEmployeesReportBatch_'s own doc comment in Report.gs for
 * why that used to happen -- fixed going forward for an uncaught throw, but
 * Apps Script's own hard execution-time-limit kill still isn't catchable
 * and can strand one the same way). Thin wrapper around
 * sweepStrayAllEmployeesReportTriggers_ (Report.gs), which is also called
 * automatically by startAllEmployeesReportJob_'s stale-job recovery -- this
 * manual entry point stays for an admin who wants to sweep immediately
 * rather than wait out that 30-minute staleness window.
 *
 * ScriptApp.getProjectTriggers() only ever returns triggers owned by
 * whoever RUNS this function -- Apps Script has no API for deleting another
 * user's triggers, so any trigger the Triggers page shows as "Other user"
 * has to be deleted by that person themselves (or by hand, from the
 * Triggers page, by whoever owns it). This clears your own.
 */
function removeStrayAllEmployeesReportTriggers() {
  var removed = sweepStrayAllEmployeesReportTriggers_();
  Logger.log(removed > 0 ? removed + ' stray continueAllEmployeesReportBatch_ trigger(s) removed.' : 'No stray continueAllEmployeesReportBatch_ triggers found for you.');
}

// Sheets whose exact tab NAME and header row must never drift -- every
// getSheet_ lookup and headers.indexOf(...) call in this codebase depends on
// both. A single accidental rename or header-cell edit silently breaks every
// function that touches that sheet. Checked (and auto-repaired) by Health
// Check on every run -- see checkAndFixCriticalSheets_.
var CANONICAL_HEADERS = {
  // ExtraShift deliberately NOT listed here -- CANONICAL_HEADERS drives
  // checkAndFixCriticalSheets_'s POSITION-based repair (row[i] gets
  // overwritten to canonical[i] whenever they differ), so appending to
  // this array shifts which column index that repair reaches. If the live
  // sheet already had anything in that next column (an admin's own extra
  // column, following this same file's own "extra columns beyond the
  // canonical list are left completely untouched" rule), appending here
  // would make the repair silently relabel it "ExtraShift" instead.
  // checkEmployeesSheet_'s own ExtraShift validation below finds the
  // column by name (headers.indexOf('ExtraShift')) and simply skips the
  // check when it's absent, the same safe pattern branchCol/otEligibleCol
  // already use -- no need to declare it canonical for that to work.
  Employees: ['EmployeeID', 'Name', 'Department', 'Active', 'CreatedAt', 'SetupCodeHash', 'SetupCodeSalt', 'SetupCodeUsed', 'IsAdmin', 'Branch', 'KioskPIN', 'OTMaxMinutes', 'Salary', 'LastWorkingDay', 'OTEligible'],
  // ShiftPicked included here (unlike Employees.ExtraShift, deliberately
  // excluded above) -- AttendanceLog is append-only and entirely
  // code-managed (every column here, including this one, only ever gets
  // added via ensureColumns_/appendRow_), so there's no realistic case of
  // an admin's own hand-added extra column sitting past the canonical end
  // for the position-based repair below to clobber, unlike Employees which
  // admins actively hand-edit.
  AttendanceLog: ['Timestamp', 'EmployeeID', 'Name', 'Department', 'Type', 'Method', 'RawScanValue', 'DurationMinutes', 'Shift', 'Late', 'OT', 'OTMinutes', 'OTQuarters', 'ClientId', 'PunchBranch', 'ShiftPicked', 'BreakPlannedMinutes']
};

/**
 * Verifies (and repairs) both the tab NAME and header row of Employees and
 * AttendanceLog -- the two append-only source-of-truth sheets everything
 * else in the system is computed from. Two kinds of fat-finger damage are
 * covered:
 *
 * 1. The tab itself got renamed by accident. Detected by fingerprint: the
 *    candidate sheet's own first THREE header cells (columns A/B/C) must
 *    exactly match that sheet's canonical start ("EmployeeID"+"Name"+
 *    "Department" for Employees, "Timestamp"+"EmployeeID"+"Name" for
 *    AttendanceLog). "Schedule YYYY-MM" tabs are also excluded by name
 *    outright before any fingerprint check runs, since their columns A/B
 *    are the same "EmployeeID"/"Name" as Employees -- a 2-column fingerprint
 *    collided with them once already (see incident notes in git history);
 *    the 3rd column and the explicit name exclusion both independently rule
 *    that out now. If nothing matches, it's reported instead of guessed at
 *    -- a missed auto-fix is far cheaper than repairing the wrong sheet.
 * 2. A header CELL within row 1 got overwritten with the wrong text.
 *    Restored to the canonical name for that position, but only when the
 *    canonical name isn't already present somewhere else in the row (so a
 *    genuinely reordered column -- nothing in this codebase does that, but
 *    just in case -- is never clobbered). Extra columns an admin added
 *    beyond the canonical list are left completely untouched.
 *
 * Also checks that "Report" and "Summary" exist by name (no rename-recovery
 * attempted there -- both are pure computed views with no stable row-1
 * fingerprint to match against, and losing the tab just means it stops
 * refreshing rather than losing any data).
 */
// dryRun (optional, defaults falsy): when true, detects problems and
// describes what WOULD be repaired without touching the sheet at all --
// added for preflightHeaderCheck_, which needs to show an admin what it
// found and let them click OK before anything is actually changed. Every
// existing caller (runHealthCheck_, runHealthCheckAndEmail_) omits the
// argument and keeps today's detect-and-repair-immediately behavior.
//
// confirmBlocked (optional, defaults falsy): when true, a column that would
// otherwise just get reported as blocked (see the blockReason logic below)
// instead asks the admin Yes/No, column by column, and fixes it immediately
// on Yes. Only menuHealthCheck_ passes this -- it's the one caller with an
// admin actually watching the screen to answer; see the confirmBlocked
// comment inline below for why no other caller may.
function checkAndFixCriticalSheets_(findings, dryRun, confirmBlocked) {
  var ss = SpreadsheetApp.getActiveSpreadsheet();

  Object.keys(CANONICAL_HEADERS).forEach(function (sheetName) {
    var canonical = CANONICAL_HEADERS[sheetName];
    var sheet = ss.getSheetByName(sheetName);

    if (!sheet) {
      var candidate = ss.getSheets().filter(function (s) {
        if (CANONICAL_HEADERS[s.getName()]) return false; // already a correctly-named critical sheet
        if (/^Schedule \d{4}-\d{2}$/.test(s.getName())) return false; // shares the EmployeeID/Name start -- never a match, never touch these
        if (s.getLastColumn() < 3) return false;
        var first3 = s.getRange(1, 1, 1, 3).getValues()[0];
        return first3[0] === canonical[0] && first3[1] === canonical[1] && first3[2] === canonical[2];
      })[0];

      if (candidate) {
        var oldName = candidate.getName();
        if (!dryRun) candidate.setName(sheetName);
        sheet = candidate;
        findings.push({
          sheetName: sheetName,
          a1: null,
          fixable: true,
          message: 'Tab "' + oldName + '" ' + (dryRun ? 'looks like it was renamed from' : 'was renamed back to') + ' "' + sheetName + '" by accident (matched by its columns).'
        });
      } else {
        findings.push({
          sheetName: sheetName,
          a1: null,
          fixable: false,
          message: 'No "' + sheetName + '" tab found, and no other tab looks like it structurally. This is serious -- the whole system depends on this sheet. Check if it was deleted or renamed to something unrecognizable.'
        });
        return;
      }
    }

    var lastCol = Math.max(sheet.getLastColumn(), canonical.length);
    var headerRange = sheet.getRange(1, 1, 1, lastCol);
    var row = headerRange.getValues()[0];
    var fixed = [];
    var blocked = [];

    // On Employees ONLY (see the sheetName check inside the loop below),
    // columns with real data below row 1 are never auto-relabeled, only
    // reported -- discovered the hard way when CANONICAL_HEADERS.Employees
    // gained 7 new names (for the personal-info/PositionAllowance columns)
    // on a sheet that hadn't been migrated to the new layout yet: this loop
    // would have happily overwritten "Department"'s header cell to
    // "LegalName" etc., in place, with every Thai/Japanese value still
    // sitting right underneath -- the header text and the real data
    // silently stop matching, for every downstream column, with no error.
    // A genuinely blank column (new sheet, or a column that hasn't been
    // used yet) is still safe to auto-label, same as before.
    //
    // Computed lazily (only the first time some column actually needs it,
    // not unconditionally for every sheet on every Health Check run, and
    // never at all for AttendanceLog now that it skips this guard entirely)
    // -- the common case is every header already matching canonical, which
    // used to still pay for a full getValues() over the whole sheet
    // (unbounded for AttendanceLog) for nothing (code review catch,
    // 2026-11-03).
    var lastRow = sheet.getLastRow();
    var hasDataBelowCache = null;
    var hasDataBelow = function (col) {
      if (!hasDataBelowCache) {
        hasDataBelowCache = {};
        if (lastRow > 1) {
          var fullDataRange = sheet.getRange(2, 1, lastRow - 1, lastCol).getValues();
          for (var c = 0; c < lastCol; c++) {
            hasDataBelowCache[c] = fullDataRange.some(function (r) { return r[c] !== '' && r[c] !== null; });
          }
        }
      }
      return !!hasDataBelowCache[col];
    };

    for (var i = 0; i < canonical.length; i++) {
      if (row[i] === canonical[i]) continue;
      if (row.indexOf(canonical[i]) !== -1) continue; // present elsewhere in the row -- don't touch

      // The hasDataBelow/looksLikeAnotherRealColumn guards below exist only
      // for Employees -- the one sheet in CANONICAL_HEADERS that admins
      // actually hand-edit, where a mismatched header can legitimately mean
      // "mid-migration, real data sitting under the wrong label" rather than
      // a simple typo. AttendanceLog is the opposite: append-only and
      // entirely code-managed (every column, this one included, is only
      // ever added via ensureColumns_/appendRow_ -- see
      // CANONICAL_HEADERS.AttendanceLog's own comment above), so its column
      // order can never legitimately drift the way Employees' can. Guarding
      // it the same way just left a cleared/typo'd AttendanceLog header
      // reported-but-unrepaired for no real safety benefit -- changed
      // 2026-11-06 after an admin asked why Health Check no longer restored
      // a deleted AttendanceLog!B1 the way it did before the 2026-11-03
      // guard went in. checkAndFixScheduleHeaders_/checkAndFixSalaryHeaders_/
      // checkAndFixAllowancesHeaders_ below are code-managed the same way
      // and were never guarded like this to begin with -- this just brings
      // AttendanceLog in line with those three.
      if (sheetName !== 'Employees') {
        row[i] = canonical[i];
        fixed.push(canonical[i]);
        continue;
      }

      // A cell already labeled with some OTHER name from this sheet's own
      // canonical list is a real, known column -- just possibly misaligned
      // -- not blank filler, even with zero data rows right now (a
      // legitimately sparse field, e.g. LastWorkingDay before anyone's ever
      // left). hasDataBelow alone can't tell those two cases apart: a
      // sparse-but-real column reads identically to a genuinely never-used
      // one. Caught by code review, 2026-11-03 -- without this, the loop
      // would silently relabel a real field's header just because nothing
      // happens to be filled in under it yet.
      var looksLikeAnotherRealColumn = row[i] !== '' && canonical.indexOf(row[i]) !== -1;
      var blockReason = hasDataBelow(i) ? 'has real data underneath' : (looksLikeAnotherRealColumn ? 'already labeled as another known column' : null);

      if (blockReason) {
        // confirmBlocked -- set only by menuHealthCheck_'s interactive run,
        // never dryRun's preflightHeaderCheck_ pass and never the unattended
        // runHealthCheckAndEmail_ trigger (which has no admin at the keyboard
        // for SpreadsheetApp.getUi() to show a dialog to -- it would just
        // throw) -- turns this guard's old dead end (report-only, forcing the
        // admin to retype the header cell by hand) into a per-column Yes/No
        // an admin who's actually looking at the sheet can approve, added
        // 2026-11-06 after an admin asked for exactly that instead of hand-
        // editing cells. A Yes here only overwrites the header TEXT in row 1,
        // the same single-cell change the unguarded auto-fix path just below
        // would have made -- it never touches, moves, or deletes any data
        // below row 1, so confirming can't cause the data-relabeling damage
        // this guard exists to prevent; it just lets a human stand in for the
        // judgment call the code can't safely make alone.
        if (confirmBlocked && !dryRun) {
          var confirmUi = SpreadsheetApp.getUi();
          var confirmResponse = confirmUi.alert(
            'ตรวจสอบความผิดปกติของระบบ -- confirm header fix',
            sheetName + ' column ' + (i + 1) + ' is labeled "' + row[i] + '" but should be "' + canonical[i] + '" (' + blockReason + ').\n\n' +
              'Fix the header label to "' + canonical[i] + '"? This only changes the header text in row 1 -- it never moves, edits, or deletes any data below it.\n\n' +
              'Click No if you\'re not sure this column really is "' + canonical[i] + '" data.',
            confirmUi.ButtonSet.YES_NO
          );
          if (confirmResponse === confirmUi.Button.YES) {
            row[i] = canonical[i];
            fixed.push(canonical[i]);
            continue;
          }
        }
        blocked.push({ col: i + 1, wrongHeader: row[i], shouldBe: canonical[i], reason: blockReason });
        continue;
      }

      row[i] = canonical[i];
      fixed.push(canonical[i]);
    }

    if (fixed.length > 0) {
      if (!dryRun) headerRange.setValues([row]);
      findings.push({
        sheetName: sheetName,
        a1: null,
        fixable: true,
        message: sheetName + ' header row ' + (dryRun ? 'needs repair' : 'auto-repaired') + ': ' + fixed.join(', ') + (dryRun ? ' missing.' : ' restored.')
      });
    }

    if (blocked.length > 0) {
      // Lists EVERY blocked column, not just the first -- a sheet with
      // several misaligned columns used to understate the problem down to
      // one "e.g." example (code review catch, 2026-11-03).
      var blockedList = blocked.map(function (b) {
        return 'column ' + b.col + ' is labeled "' + b.wrongHeader + '" (expected "' + b.shouldBe + '", ' + b.reason + ')';
      }).join('; ');
      findings.push({
        sheetName: sheetName,
        a1: null,
        fixable: false,
        message: sheetName + ' header row looks structurally wrong in ' + blocked.length + ' column(s): ' + blockedList + '. ' +
          'Not auto-fixed -- overwriting the header text alone could relabel real data, or hide a real column that ' +
          'just has no data yet, without moving anything. This usually means the sheet is missing columns a setup ' +
          'script needs to insert (e.g. a migration that was never run), not a simple typo. Check the sheet structure ' +
          'by hand before touching anything.'
      });
    }
  });

  ['Report', 'Summary'].forEach(function (sheetName) {
    if (ss.getSheetByName(sheetName)) return;
    findings.push({
      sheetName: sheetName,
      a1: null,
      fixable: false,
      message: 'No "' + sheetName + '" tab found -- was it renamed or deleted? Needed for ' +
        (sheetName === 'Report' ? 'the daily report view.' : 'monthly totals and OT pay.')
    });
  });
}

/** Same idea as checkAndFixCriticalSheets_, scoped to columns A ("EmployeeID") and B ("Name") of every "Schedule YYYY-MM" tab -- those two never legitimately hold anything else. dryRun: see checkAndFixCriticalSheets_. */
function checkAndFixScheduleHeaders_(findings, dryRun) {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var scheduleSheets = ss.getSheets().filter(function (s) { return /^Schedule \d{4}-\d{2}$/.test(s.getName()); });

  scheduleSheets.forEach(function (sheet) {
    if (sheet.getLastColumn() < 2) return;
    var headerRange = sheet.getRange(1, 1, 1, 2);
    var row = headerRange.getValues()[0];
    var fixed = [];

    if (row[0] !== 'EmployeeID') { row[0] = 'EmployeeID'; fixed.push('EmployeeID'); }
    if (row[1] !== 'Name') { row[1] = 'Name'; fixed.push('Name'); }

    if (fixed.length > 0) {
      if (!dryRun) headerRange.setValues([row]);
      findings.push({
        sheetName: sheet.getName(),
        a1: null,
        fixable: true,
        message: sheet.getName() + ' header row ' + (dryRun ? 'needs repair' : 'auto-repaired') + ': ' + fixed.join(', ') + (dryRun ? ' missing.' : ' restored.')
      });
    }
  });
}

/**
 * Same idea as checkAndFixScheduleHeaders_ just above, for columns A
 * ("EmployeeID"), B ("Name") and C ("Salary") of every "Salary YYYY-MM"
 * tab -- added the same day a corrupted Employees sheet header (A1 showing
 * "10" instead of "EmployeeID") silently broke OT Pay everywhere with no
 * visible error. getSalaryForMonth_ (Attendance.gs) finds the Salary
 * column by header NAME, not position, so a typo'd/overwritten header
 * cell here would otherwise make every Thai employee's OT Pay for that
 * month silently go blank with nothing pointing at the cause.
 *
 * dryRun: see checkAndFixCriticalSheets_.
 */
function checkAndFixSalaryHeaders_(findings, dryRun) {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var salarySheets = ss.getSheets().filter(function (s) { return /^Salary \d{4}-\d{2}$/.test(s.getName()); });

  salarySheets.forEach(function (sheet) {
    if (sheet.getLastColumn() < 3) return;
    var headerRange = sheet.getRange(1, 1, 1, 3);
    var row = headerRange.getValues()[0];
    var fixed = [];

    if (row[0] !== 'EmployeeID') { row[0] = 'EmployeeID'; fixed.push('EmployeeID'); }
    if (row[1] !== 'Name') { row[1] = 'Name'; fixed.push('Name'); }
    if (row[2] !== 'Salary') { row[2] = 'Salary'; fixed.push('Salary'); }

    if (fixed.length > 0) {
      if (!dryRun) headerRange.setValues([row]);
      findings.push({
        sheetName: sheet.getName(),
        a1: null,
        fixable: true,
        message: sheet.getName() + ' header row ' + (dryRun ? 'needs repair' : 'auto-repaired') + ': ' + fixed.join(', ') + (dryRun ? ' missing.' : ' restored.')
      });
    }

    // Column D, "OT Eligible" -- checked ONLY on a sheet already migrated to
    // the new 5-column layout (getLastColumn() >= 5). This check runs
    // automatically before many menu actions (preflightHeaderCheck_), not
    // just the manual "Health Check" menu item -- an older, not-yet-migrated
    // sheet is still exactly 4 columns wide (D is the live OT-per-quarter
    // formula column, not "OT Eligible" yet), and "fixing" its header text
    // here would relabel that formula column without ever actually moving
    // it to E first, corrupting the sheet the moment an admin clicks almost
    // any menu item after this column was introduced -- before they ever
    // get a chance to run "Create/Update Schedule + Salary Sheet" themselves,
    // which is the ONLY place the real column-D-to-E migration happens
    // (buildSalarySheet_, Report.gs). An un-migrated sheet is left
    // completely untouched by this check, same as before this column
    // existed, until that migration runs.
    if (sheet.getLastColumn() >= 5 && sheet.getRange(1, 4).getValue() !== 'OT Eligible') {
      if (!dryRun) sheet.getRange(1, 4).setValue('OT Eligible');
      findings.push({
        sheetName: sheet.getName(),
        a1: null,
        fixable: true,
        message: sheet.getName() + ' header row ' + (dryRun ? 'needs repair' : 'auto-repaired') + ': OT Eligible' + (dryRun ? ' missing.' : ' restored.')
      });
    }
  });
}

/**
 * Same idea as checkAndFixScheduleHeaders_/checkAndFixSalaryHeaders_ above,
 * for the single "Allowances" tab -- reuses ALLOWANCES_HEADERS (Allowances.gs,
 * the same constant getOrCreateAllowancesSheet_ writes when first creating
 * this sheet) rather than a second, independent copy of the column list, so
 * the two can never drift apart. Every reader (readAllowanceRows_ and
 * everything built on it -- Summary's Special Allowance column, the
 * Dashboard's Allowance tooltip, the Print Employee Report's itemized
 * lines) finds its columns by header NAME, not position, so a typo'd/
 * overwritten header cell here would otherwise silently zero out every
 * employee's Special Allowance everywhere, with nothing pointing at the
 * cause -- the exact failure class the Employees!A1 incident this same day
 * already demonstrated.
 *
 * dryRun: see checkAndFixCriticalSheets_.
 */
function checkAndFixAllowancesHeaders_(findings, dryRun) {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = ss.getSheetByName(ALLOWANCES_SHEET_NAME);
  if (!sheet || sheet.getLastColumn() < ALLOWANCES_HEADERS.length) return; // not created yet (no Allowance ever added) -- nothing to check

  var headerRange = sheet.getRange(1, 1, 1, ALLOWANCES_HEADERS.length);
  var row = headerRange.getValues()[0];
  var fixed = [];

  ALLOWANCES_HEADERS.forEach(function (canonical, i) {
    if (row[i] !== canonical) { row[i] = canonical; fixed.push(canonical); }
  });

  if (fixed.length > 0) {
    if (!dryRun) headerRange.setValues([row]);
    findings.push({
      sheetName: sheet.getName(),
      a1: null,
      fixable: true,
      message: sheet.getName() + ' header row ' + (dryRun ? 'needs repair' : 'auto-repaired') + ': ' + fixed.join(', ') + (dryRun ? ' missing.' : ' restored.')
    });
  }
}

/**
 * Same idea as checkAndFixAllowancesHeaders_ just above, for the "Historical
 * Summary" tab (HistoricalSummary.gs) -- reuses getHistoricalSummaryHeaders_
 * rather than a second, independent copy of the column list, so the two can
 * never drift apart. Every reader of that sheet (an admin reading it
 * directly -- it has no code-side reader, by design, see its own top-of-file
 * comment) finds columns by name/position from that same header row, so a
 * typo'd/overwritten header cell here would otherwise silently mislabel
 * every backfilled month's numbers with nothing pointing at the cause --
 * the exact failure class the Employees!A1 incident already demonstrated.
 *
 * dryRun: see checkAndFixCriticalSheets_.
 */
function checkAndFixHistoricalSummaryHeaders_(findings, dryRun) {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = ss.getSheetByName(HISTORICAL_SUMMARY_SHEET_NAME);
  var canonical = getHistoricalSummaryHeaders_();
  if (!sheet || sheet.getLastColumn() < canonical.length) return; // not created yet (no month ever seeded) -- nothing to check

  var headerRange = sheet.getRange(1, 1, 1, canonical.length);
  var row = headerRange.getValues()[0];
  var fixed = [];

  canonical.forEach(function (c, i) {
    if (row[i] !== c) { row[i] = c; fixed.push(c); }
  });

  if (fixed.length > 0) {
    if (!dryRun) headerRange.setValues([row]);
    findings.push({
      sheetName: sheet.getName(),
      a1: null,
      fixable: true,
      message: sheet.getName() + ' header row ' + (dryRun ? 'needs repair' : 'auto-repaired') + ': ' + fixed.join(', ') + (dryRun ? ' missing.' : ' restored.')
    });
  }
}

/**
 * Verifies/repairs the live "Report" and "Summary" tabs' OWN control cells
 * -- the Year/Month label text (A1/A2) and, more importantly, the B1/B2
 * dropdown cells refreshLiveReportSheet_/refreshLiveSummarySheet_
 * (Report.gs) read on every refresh. Added 2026-11-12 -- until now,
 * checkAndFixCriticalSheets_ only confirmed these two tabs exist BY NAME
 * (see its own doc comment: "no rename-recovery attempted there... pure
 * computed views with no stable row-1 fingerprint"), never looked at
 * what's actually in their first few rows.
 *
 * Why this matters: if B1/B2's value is cleared or its dropdown (data
 * validation) is deleted, both refresh functions silently `return` early
 * on a blank/invalid year or month (Report.gs) -- no thrown error, no
 * alert, the table just quietly stops updating. Exactly the "looks fine,
 * quietly wrong" failure class Health Check exists to catch elsewhere
 * (the Employees!A1 incident referenced throughout this file).
 *
 * No `dryRun` param, unlike the header-restore checks above -- this is
 * only ever called from runHealthCheck_ (the full "Health Check" menu
 * item), never from preflightHeaderCheck_, so it always repairs
 * immediately, same as the content-level checks further down this file
 * (checkEmployeesSheet_ etc). Deliberately NOT added to
 * preflightHeaderCheck_: unlike Employees/Schedule/Salary/Allowances/
 * Historical Summary, no OTHER menu command reads Report/Summary's own
 * cells before doing its own work (the various admin actions that touch
 * them only ever WRITE a fresh refresh afterward) -- a broken
 * Report/Summary tab just means those two views stop refreshing, not
 * that some other button's own data read breaks, so there's nothing for
 * a fast pre-check to protect here.
 *
 * Existence-only check on the dropdown (just "does B1/B2 have a data
 * validation rule at all", not "does its list still match exactly") --
 * matches the rigor level of every other check in this file; a dropdown
 * that's merely gone stale (e.g. still capped at an old year) is a
 * different, much lower-stakes mistake than one that's been deleted
 * outright and is now silently breaking the refresh. A blank B1/B2 is
 * reseeded with today's year/month -- but ONLY when genuinely blank,
 * same "blank-only fill" discipline this codebase already uses everywhere
 * else (e.g. the OT Eligible column migration in buildSalarySheet_) --
 * never overwriting an admin's real Year/Month selection.
 */
function checkAndFixLiveReportSummaryStructure_(findings) {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var thisYear = new Date().getFullYear();
  var years = [];
  for (var y = thisYear - 1; y <= thisYear + 3; y++) years.push(y);
  var months = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 'All']; // identical list on both sheets -- confirmed by reading setupLiveReportSheet/setupLiveSummarySheet (Report.gs)

  [LIVE_REPORT_SHEET_NAME, LIVE_SUMMARY_SHEET_NAME].forEach(function (sheetName) {
    var sheet = ss.getSheetByName(sheetName);
    if (!sheet) return; // checkAndFixCriticalSheets_ already reports a missing tab

    var fixed = [];

    var a1 = sheet.getRange('A1');
    if (a1.getValue() !== 'Year:') { a1.setValue('Year:'); fixed.push('A1 label'); }
    var a2 = sheet.getRange('A2');
    if (a2.getValue() !== 'Month:') { a2.setValue('Month:'); fixed.push('A2 label'); }

    var yearCell = sheet.getRange('B1');
    if (!yearCell.getDataValidation()) {
      yearCell.setDataValidation(SpreadsheetApp.newDataValidation().requireValueInList(years, true).build());
      fixed.push('B1 dropdown');
    }
    if (!yearCell.getValue()) { yearCell.setValue(thisYear); fixed.push('B1 value'); }

    var monthCell = sheet.getRange('B2');
    if (!monthCell.getDataValidation()) {
      monthCell.setDataValidation(SpreadsheetApp.newDataValidation().requireValueInList(months, true).build());
      fixed.push('B2 dropdown');
    }
    if (!monthCell.getValue()) { monthCell.setValue(new Date().getMonth() + 1); fixed.push('B2 value'); }

    if (fixed.length > 0) {
      findings.push({
        sheetName: sheetName,
        a1: null,
        fixable: true,
        message: sheetName + ' auto-repaired: ' + fixed.join(', ') + ' restored.'
      });
      // A repaired blank/invalid B1/B2 means the table below was stale --
      // refresh immediately so the fix is visible without the admin having
      // to re-touch the dropdown themselves.
      if (sheetName === LIVE_REPORT_SHEET_NAME) refreshLiveReportSheet_();
      else refreshLiveSummarySheet_();
    }
  });
}

/**
 * The whole point of DASHBOARD_VIEWER_PASSWORD_DAILY (see
 * checkDailyViewerPassword_/requireDashboardAccess_, Auth.gs/Report.gs) is
 * that it grants LESS access than DASHBOARD_VIEWER_PASSWORD -- Daily only,
 * never Monthly/OT-Special. Nothing stops an admin from setting both Script
 * Properties to the same value by mistake (copy-paste, or setting the daily
 * one before remembering one already exists), which would silently restore
 * full access to anyone holding the "employee" password with no error or
 * warning anywhere -- can't be caught by either setter function in
 * isolation (each only ever sees the one property it's writing), so Health
 * Check is the one place positioned to compare both at once. Flags it as a
 * finding but never auto-fixes it (there's no safe "correct" value to pick
 * -- only the admin knows which of the two passwords should actually
 * change).
 */
function checkDashboardPasswordCollision_(findings) {
  var full = getProp_('DASHBOARD_VIEWER_PASSWORD');
  var daily = getProp_('DASHBOARD_VIEWER_PASSWORD_DAILY');
  if (full && daily && full === daily) {
    findings.push({
      sheetName: 'Script Properties',
      a1: null,
      message: 'DASHBOARD_VIEWER_PASSWORD and DASHBOARD_VIEWER_PASSWORD_DAILY are set to the same value -- the daily.html-only password currently also unlocks Monthly/OT-Special data. Set them to two different passwords (Apps Script editor > setDashboardDailyViewerPassword(), or Project Settings > Script Properties).'
    });
  }
}

/** Department spelling, missing Kiosk PIN, an Active column value that isn't cleanly TRUE/FALSE, and an ExtraShift that isn't a valid SHIFTS entry. */
function checkEmployeesSheet_(findings) {
  var sheet = getSheet_('Employees');
  var values = sheet.getDataRange().getValues();
  var headers = values[0];
  var deptCol = headers.indexOf('Department');
  var branchCol = headers.indexOf('Branch'); // -1 until the admin adds this column -- skip the check until then
  var activeCol = headers.indexOf('Active');
  var pinCol = headers.indexOf('KioskPIN');
  var nameCol = headers.indexOf('Name');
  var otEligibleCol = headers.indexOf('OTEligible'); // -1 until the admin adds this column -- skip the check until then
  var extraShiftCol = headers.indexOf('ExtraShift'); // -1 until the admin adds this column -- skip the check until then

  // Accumulated inside the same pass as every other per-row check below
  // (not a second loop over `values`) -- see the duplicate-PIN reporting
  // block after the loop for why this has to include Inactive rows too.
  var pinRows = {};

  for (var i = 1; i < values.length; i++) {
    var row = values[i];
    var name = row[nameCol];
    var rawActive = row[activeCol];

    if (rawActive !== '' && rawActive !== true && rawActive !== false && rawActive !== 'TRUE' && rawActive !== 'FALSE') {
      findings.push({
        sheetName: 'Employees',
        a1: sheet.getRange(i + 1, activeCol + 1).getA1Notation(),
        message: name + ': Active column has an unexpected value ("' + rawActive + '") -- should be TRUE or FALSE.'
      });
    }

    var rawPinForDupCheck = String(row[pinCol] || '').trim();
    if (rawPinForDupCheck) {
      var dupPinKey = pad4_(rawPinForDupCheck);
      if (!pinRows[dupPinKey]) pinRows[dupPinKey] = [];
      pinRows[dupPinKey].push({ row: i + 1, name: name, active: isTrue_(rawActive) });
    }

    if (!isTrue_(rawActive)) continue;

    var dept = row[deptCol];
    if (dept !== 'Japanese' && dept !== 'Thai') {
      findings.push({
        sheetName: 'Employees',
        a1: sheet.getRange(i + 1, deptCol + 1).getA1Notation(),
        message: name + ': Department is "' + dept + '" -- should be exactly "Japanese" or "Thai".'
      });
    }

    if (branchCol !== -1 && BRANCHES.indexOf(row[branchCol]) === -1) {
      findings.push({
        sheetName: 'Employees',
        a1: sheet.getRange(i + 1, branchCol + 1).getA1Notation(),
        message: name + ': Branch is "' + row[branchCol] + '" -- should be exactly one of: ' + BRANCHES.join(', ') + '.'
      });
    }

    var pin = String(row[pinCol] || '').trim();
    if (!pin) {
      findings.push({
        sheetName: 'Employees',
        a1: sheet.getRange(i + 1, pinCol + 1).getA1Notation(),
        message: name + ': Active but has no Kiosk PIN -- needs one assigned.'
      });
    } else if (pin.length !== 4) {
      findings.push({
        sheetName: 'Employees',
        a1: sheet.getRange(i + 1, pinCol + 1).getA1Notation(),
        message: name + ': Kiosk PIN is "' + pin + '" (' + pin.length + ' digit' + (pin.length === 1 ? '' : 's') + ') -- should always be 4. Likely lost a leading zero from a manual edit.'
      });
    }

    if (otEligibleCol !== -1) {
      var rawOtEligible = row[otEligibleCol];
      // Blank is valid here (defaults to eligible -- see isOtEligible_), unlike Active where blank effectively means inactive.
      if (rawOtEligible !== '' && rawOtEligible !== true && rawOtEligible !== false && rawOtEligible !== 'TRUE' && rawOtEligible !== 'FALSE') {
        findings.push({
          sheetName: 'Employees',
          a1: sheet.getRange(i + 1, otEligibleCol + 1).getA1Notation(),
          message: name + ': OTEligible column has an unexpected value ("' + rawOtEligible + '") -- should be TRUE or FALSE.'
        });
      }
    }

    if (extraShiftCol !== -1) {
      // Blank is valid (most employees have no extra Kiosk shift choice at
      // all -- see shiftChoicesFor_ in Attendance.gs). Can hold more than
      // one shift, comma-separated (e.g. "7:00-17:00, 8:00-18:30") -- each
      // piece must pass isValidShiftChoice_ (Attendance.gs) on its own, the
      // exact same check shiftChoicesFor_ itself applies before ever
      // offering ExtraShift as a Kiosk pick, so an invalid piece here is
      // already harmless (never reaches the Kiosk or gets written anywhere)
      // by the time this finding surfaces; this is just telling the admin
      // to go fix the typo.
      var extraPieces = parseExtraShifts_(row[extraShiftCol]);
      var flaggedExtraPieces = []; // dedupe -- "abc, abc" should only ever produce one finding for the cell
      for (var ei = 0; ei < extraPieces.length; ei++) {
        if (!isValidShiftChoice_(extraPieces[ei]) && flaggedExtraPieces.indexOf(extraPieces[ei]) === -1) {
          flaggedExtraPieces.push(extraPieces[ei]);
          findings.push({
            sheetName: 'Employees',
            a1: sheet.getRange(i + 1, extraShiftCol + 1).getA1Notation(),
            message: name + ': ExtraShift has "' + extraPieces[ei] + '" -- should be a plain clock-time shift that\'s also in the SHIFTS list (e.g. "8:30-17:30"), not a Leave/Holiday value, the "Event ..." form, or a typo. Multiple shifts can go in the same cell separated by commas.'
          });
        }
      }
    }
  }

  // Duplicate Kiosk PINs (pinRows built above, inside the main loop) --
  // findEmployeeByKioskPin_ (used by every live Kiosk path: check-in,
  // lookup, My Schedule, and the device-wide daily schedule sync too)
  // matches on PIN alone, first match in raw sheet row order, with NO
  // Active check of its own -- so this compares ALL rows, not just Active
  // ones: an Inactive employee's leftover PIN sitting earlier in the sheet
  // can silently shadow an Active employee assigned the same PIN later,
  // exactly as if two Active employees shared it. Only reported when at
  // least one row in the group is Active, though (two Inactive rows
  // sharing a stale PIN affects nobody).
  Object.keys(pinRows).forEach(function (dupPin) {
    var rows = pinRows[dupPin];
    if (rows.length < 2) return;
    if (!rows.some(function (r) { return r.active; })) return;
    var names = rows.map(function (r) { return r.name + (r.active ? '' : ' (inactive)'); }).join(', ');
    rows.forEach(function (r) {
      findings.push({
        sheetName: 'Employees',
        a1: sheet.getRange(r.row, pinCol + 1).getA1Notation(),
        message: r.name + ': Kiosk PIN "' + dupPin + '" is shared with: ' + names + ' -- PINs must be unique, or one person\'s taps get attributed to the other (whichever row comes first in the sheet wins live, active or not).'
      });
    });
  });
}

/** Active employees missing from this month's Schedule, and shift cells that don't match the SHIFTS dropdown, a valid Special Shift, or a known Half Day Leave label. */
function checkCurrentSchedule_(findings, activeEmployees) {
  var now = new Date();
  var year = now.getFullYear();
  var month = now.getMonth() + 1;
  var today = now.getDate();
  var sheetName = 'Schedule ' + year + '-' + (month < 10 ? '0' + month : month);
  var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(sheetName);

  if (!sheet) {
    findings.push({ sheetName: 'Employees', a1: null, message: 'No "' + sheetName + '" sheet exists yet for this month.' });
    return;
  }

  var values = sheet.getDataRange().getValues();
  var headers = values[0];
  var idCol = headers.indexOf('EmployeeID');
  var nameCol = headers.indexOf('Name');

  var scheduledIds = {};
  for (var s = 1; s < values.length; s++) scheduledIds[String(values[s][idCol])] = true;

  activeEmployees.forEach(function (emp) {
    if (!scheduledIds[String(emp.EmployeeID)]) {
      findings.push({
        sheetName: sheetName,
        a1: null,
        message: emp.Name + ' is Active but missing from ' + sheetName + ' -- run "สร้าง/อัปเดตตารางกะ + ชีตเงินเดือน" to add them.'
      });
    }
  });

  // See resolveScheduleDayColumns_'s own doc comment (Attendance.gs) for why
  // this isn't headers.indexOf(d) -- a manually-retyped header cell would
  // silently fail that exact-type match and skip every check for that day.
  var dayCols = resolveScheduleDayColumns_(headers);
  // resolveScheduleDayColumns_ only trusts a header whose raw cell type is
  // already number or string (deliberately -- see its own comment on why a
  // boolean/Date-typed header must NOT be coerced into matching a day, to
  // avoid a false match like Number(true) === 1). That's the right call for
  // every READER of this sheet, but it means a header corrupted into some
  // OTHER type (e.g. accidentally reformatted as a Date) would otherwise
  // silently vanish from every check with nothing to ever flag it -- so
  // Health Check specifically (whose whole job is catching exactly this
  // kind of data-quality problem) checks for that gap here instead.
  for (var d = 1; d <= today; d++) {
    if (!dayCols.hasOwnProperty(d)) {
      findings.push({
        sheetName: sheetName,
        a1: null,
        message: 'Could not find a column for day ' + d + ' on ' + sheetName + ' -- its header cell may be missing or not formatted as a number (try re-typing it).'
      });
    }
  }
  for (var r = 1; r < values.length; r++) {
    for (var d = 1; d <= today; d++) {
      var dayCol = dayCols.hasOwnProperty(d) ? dayCols[d] : -1;
      if (dayCol === -1) continue;
      var cellValue = String(values[r][dayCol] || '').trim();
      if (!cellValue) continue;
      // A well-formed Special Shift (isValidSpecialShiftSubmission_) is
      // never in SHIFTS by design -- it's a custom, employee-typed one-off,
      // not a pre-approved dropdown option -- so an exact-match-only check
      // here flagged EVERY Special Shift as "typed instead of picked",
      // real incident 2026-10-05. The HALF_DAY_LEAVE_COUNTS_AS_ check
      // alongside it is specifically for the LEGACY pre-2026-10-02 plain
      // Half Day labels ("Half Day Annual Leave", no embedded time) that
      // the Half Day AM/PM fix removed from SHIFTS -- the current AM/PM
      // variants are still literally in SHIFTS and already pass the first
      // check on their own; this one just keeps an old Schedule sheet's
      // not-yet-migrated label from being wrongly flagged too. Don't drop
      // this check as "redundant" -- it's the legacy labels' only path to
      // passing, even though it looks like a no-op for the current ones.
      // isEventShift_ alongside them for the exact same reason, added
      // 2026-10-20 when 'Event 8:00-17:00' was renamed/split into 'Event
      // Full Day 8:00-17:00'/'Event Half Day 8:00-12:30' with no migration
      // of already-existing Schedule sheet cells -- an old cell still
      // reading the pre-rename label is no longer an exact SHIFTS member,
      // but isEventShift_'s /^Event\b/ prefix match (the same check every
      // other piece of Late/OT/absence logic already trusts) still
      // recognizes it correctly, so Health Check must too. Unlike the
      // other two checks, this one never goes stale the way a hardcoded
      // legacy-label list would -- any future Event-prefixed rename stays
      // covered automatically.
      // Only a value that fails ALL FOUR checks is a real typo/corruption
      // worth flagging.
      if (SHIFTS.indexOf(cellValue) === -1 && !isEventShift_(cellValue) && !isValidSpecialShiftSubmission_(cellValue) && !HALF_DAY_LEAVE_COUNTS_AS_.hasOwnProperty(cellValue)) {
        findings.push({
          sheetName: sheetName,
          a1: sheet.getRange(r + 1, dayCol + 1).getA1Notation(),
          message: values[r][nameCol] + ', day ' + d + ': "' + cellValue + '" doesn\'t match any Shift option -- typed instead of picked from the dropdown?'
        });
      }
    }
  }
}

/**
 * IN rows with no matching OUT, for days that have already fully passed
 * (not today -- they may still be at work).
 *
 * An overnight Special Shift's IN-today/OUT-tomorrow split is never
 * flagged -- see overnightSpecialShiftPairSatisfies_ (Attendance.gs). That
 * needs the shift text (not read by this function before) and OUT rows
 * timestamped TODAY (excluded from the main scan below for every other
 * purpose, since today's own IN is never flagged here either -- "may still
 * be at work"): today's OUT rows are still collected into `outByKey`, just
 * never used to flag anything on their own, only to confirm a PRIOR day's
 * overnight pairing.
 */
function checkMissingCheckouts_(findings) {
  var sheet = getSheet_('AttendanceLog');
  var values = sheet.getDataRange().getValues();
  var headers = values[0];
  var tsCol = headers.indexOf('Timestamp');
  var idCol = headers.indexOf('EmployeeID');
  var nameCol = headers.indexOf('Name');
  var typeCol = headers.indexOf('Type');

  var now = new Date();
  var year = now.getFullYear();
  var month = now.getMonth() + 1;
  var today = now.getDate();
  var daysInMonth = new Date(year, month, 0).getDate();
  var scheduledShiftsForMonth = getScheduledShiftsForMonth_(year, month);

  var inByKey = {};
  var outByKey = {};
  for (var i = 1; i < values.length; i++) {
    var ts = new Date(values[i][tsCol]);
    if (ts.getFullYear() !== year || ts.getMonth() + 1 !== month) continue;
    var day = ts.getDate();

    var key = String(values[i][idCol]) + '|' + day;
    if (values[i][typeCol] === 'IN') {
      if (day >= today) continue; // today's own IN is never flagged -- may still be at work
      inByKey[key] = { rowNumber: i + 1, name: values[i][nameCol] };
    } else if (values[i][typeCol] === 'OUT') {
      outByKey[key] = true; // collected through TODAY (not stopped at yesterday like IN) -- an overnight pairing's OUT can land today
    }
  }

  Object.keys(inByKey).forEach(function (key) {
    if (outByKey[key]) return;
    var info = inByKey[key];
    var parts = key.split('|');
    var employeeId = parts[0];
    var day2 = Number(parts[1]);
    var shiftsByDay = scheduledShiftsForMonth[employeeId] || {};
    if (overnightSpecialShiftPairSatisfies_(employeeId, shiftsByDay, {}, outByKey, day2, daysInMonth, 'OUT')) return;
    findings.push({
      sheetName: 'AttendanceLog',
      a1: sheet.getRange(info.rowNumber, typeCol + 1).getA1Notation(),
      message: info.name + ': has IN on day ' + day2 + ' but no matching OUT -- forgot to check out?'
    });
  });
}

/**
 * Active employees scheduled a real shift (not blank, not a full day off --
 * see FULL_DAY_OFF_SHIFTS -- "Half Day Annual/Sick Leave" still counts,
 * they're expected in for half the day) on a day that's already fully passed, but with no
 * check-in recorded at all -- not "forgot to check out"
 * (checkMissingCheckouts_ already covers that), this is nothing on the
 * books whatsoever. Usually means either they genuinely forgot to tap the
 * kiosk all day, or the day should have been marked Leave/Holiday on the
 * Schedule but wasn't.
 *
 * year/month default to the current month (Health Check's own use). Pass
 * them explicitly to check a different month -- e.g. "Recompute Late/OT for
 * ALL Months" calls this once per month it just recomputed. For the current
 * month only days before today are checked (today may not be over yet); for
 * a fully past month every day is checked; a future month is skipped
 * entirely since no days there have passed yet.
 *
 * An overnight Special Shift's OUT-today/IN-yesterday split is never
 * flagged as a missing IN -- see overnightSpecialShiftPairSatisfies_
 * (Attendance.gs).
 */
function checkMissingAttendance_(findings, activeEmployees, year, month) {
  var now = new Date();
  if (year === undefined) year = now.getFullYear();
  if (month === undefined) month = now.getMonth() + 1;

  var isFutureMonth = year > now.getFullYear() || (year === now.getFullYear() && month > now.getMonth() + 1);
  if (isFutureMonth) return;

  var daysInMonth = new Date(year, month, 0).getDate();
  var isCurrentMonth = year === now.getFullYear() && month === now.getMonth() + 1;
  var lastDayToCheck = isCurrentMonth ? now.getDate() - 1 : daysInMonth;
  if (lastDayToCheck < 1) return;

  var sheetName = 'Schedule ' + year + '-' + (month < 10 ? '0' + month : month);
  var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(sheetName);
  if (!sheet) return; // checkCurrentSchedule_ already reports a missing Schedule sheet

  var scheduledShiftsForMonth = getScheduledShiftsForMonth_(year, month);

  var logSheet = getSheet_('AttendanceLog');
  var logValues = logSheet.getDataRange().getValues();
  var logHeaders = logValues[0];
  var logIdCol = logHeaders.indexOf('EmployeeID');
  var logTsCol = logHeaders.indexOf('Timestamp');
  var logTypeCol = logHeaders.indexOf('Type');

  var hasInByKey = {};
  for (var i = 1; i < logValues.length; i++) {
    if (logValues[i][logTypeCol] !== 'IN') continue;
    var ts = new Date(logValues[i][logTsCol]);
    if (ts.getFullYear() !== year || ts.getMonth() + 1 !== month) continue;
    hasInByKey[String(logValues[i][logIdCol]) + '|' + ts.getDate()] = true;
  }

  activeEmployees.forEach(function (emp) {
    var shiftsByDay = scheduledShiftsForMonth[emp.EmployeeID] || {};
    for (var day = 1; day <= lastDayToCheck; day++) {
      var shift = shiftsByDay[day];
      if (!shift || FULL_DAY_OFF_SHIFTS.indexOf(shift) !== -1) continue; // "Half Day Annual/Sick Leave" stays checked -- still expected in for half the day
      if (isEventShift_(shift)) continue; // an Event day is designed to need no real punch at all -- see eventShiftOverrideTimestamp_/isEventShift_ and the same exclusion in Report.gs's own attendance totals
      if (hasInByKey[String(emp.EmployeeID) + '|' + day]) continue;
      // Overnight Special Shift: today's "missing" IN may really be
      // yesterday's -- see overnightSpecialShiftPairSatisfies_'s own doc
      // comment (Attendance.gs). hasOutByKey isn't tracked by this
      // function (it only ever cares about missing IN), so an empty map is
      // passed -- the helper never reads it for missingSide 'IN'.
      if (overnightSpecialShiftPairSatisfies_(emp.EmployeeID, shiftsByDay, hasInByKey, {}, day, daysInMonth, 'IN')) continue;
      findings.push({
        sheetName: sheetName,
        a1: null,
        message: emp.Name + ', day ' + day + ': scheduled "' + shift + '" but no check-in recorded at all -- forgot to punch, or should this day be marked Leave instead?'
      });
    }
  });
}
