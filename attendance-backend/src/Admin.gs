/**
 * Employees are added directly in the Employees sheet (Name/Department/Active,
 * then "Generate Kiosk Codes for Everyone" assigns their KioskPIN) -- no setup
 * code needed, since regular employees never log into the app. Setup codes are
 * still used, but only for pairing an admin account onto a device
 * (handleAdminResetCode_). migrateToPairingAuth is a one-off, run manually once
 * from the editor, to add the columns this auth model needs and bootstrap the
 * first admin.
 */

/**
 * One-off cleanup: updates AttendanceLog's Department column on every row to
 * match each employee's *current* Employees sheet Department, wherever they
 * differ (e.g. an old row still says "Japanese Staff" from before Department
 * was standardized to just "Japanese"/"Thai"). Purely cosmetic/audit-trail --
 * Report, Summary, and the OT recompute tool all read the current Employees
 * data directly, never this column, so this has no effect on any
 * calculation. Safe to run repeatedly. Select syncAttendanceLogDepartments
 * in the editor's toolbar dropdown and Run. Check View > Logs for a summary.
 */
function syncAttendanceLogDepartments() {
  var sheet = getSheet_('AttendanceLog');
  var values = sheet.getDataRange().getValues();
  var headers = values[0];
  var idCol = headers.indexOf('EmployeeID');
  var deptCol = headers.indexOf('Department');

  var updated = 0;
  for (var i = 1; i < values.length; i++) {
    var employeeId = String(values[i][idCol]);
    var found = findEmployeeRow_(employeeId);
    if (!found) continue;
    var currentDept = found.row.Department;
    if (values[i][deptCol] !== currentDept) {
      sheet.getRange(i + 1, deptCol + 1).setValue(currentDept);
      updated++;
    }
  }
  Logger.log('Updated Department on ' + updated + ' row(s).');
}

/**
 * One-off: sets AttendanceLog's Timestamp column to display as
 * dd/mm/yyyy hh:mm:ss (matching the Report sheet's dd/MM/yyyy Date column),
 * instead of whatever locale-default format (e.g. M/D/YYYY) it had before.
 * This only changes how the existing Date values are *displayed* -- the
 * underlying timestamps, and anything that reads them (Late/OT calculations,
 * sorting, Report/Summary), are untouched, since they read the real Date
 * value, not its display text. Covers 100,000 rows, well beyond any
 * realistic row count, so future check-ins inherit the format automatically
 * too. Safe to run repeatedly. Select fixAttendanceLogTimestampFormat in the
 * editor's toolbar dropdown and Run.
 */
function fixAttendanceLogTimestampFormat() {
  var sheet = getSheet_('AttendanceLog');
  var headers = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];
  var tsCol = headers.indexOf('Timestamp');
  sheet.getRange(2, tsCol + 1, 100000, 1).setNumberFormat('dd/mm/yyyy hh:mm:ss');
  Logger.log('Timestamp column formatted as dd/mm/yyyy hh:mm:ss.');
}

/**
 * Scheduled deactivation sweep: for every employee still Active with a
 * LastWorkingDay before today, flips Active to FALSE. Time-driven trigger
 * target (see setupDailyEmployeeLifecycleTrigger), so it can't use
 * SpreadsheetApp.getUi() -- logs a summary to View > Logs instead. Also
 * called directly by menuDeactivateEmployee_ right after saving a date, so a
 * past/today date takes effect immediately instead of waiting for tomorrow's
 * run.
 */
function applyScheduledDeactivations_() {
  ensureColumns_('Employees', ['LastWorkingDay']);
  var sheet = getSheet_('Employees');
  var values = sheet.getDataRange().getValues();
  var headers = values[0];
  var activeCol = headers.indexOf('Active');
  var lastDayCol = headers.indexOf('LastWorkingDay');
  var nameCol = headers.indexOf('Name');

  var now = new Date();
  var today = new Date(now.getFullYear(), now.getMonth(), now.getDate());

  var deactivated = [];
  for (var i = 1; i < values.length; i++) {
    if (!isTrue_(values[i][activeCol])) continue;
    var lastDayRaw = values[i][lastDayCol];
    if (!lastDayRaw) continue;
    var lastDay = new Date(lastDayRaw);
    if (isNaN(lastDay.getTime())) continue;
    var lastDayOnly = new Date(lastDay.getFullYear(), lastDay.getMonth(), lastDay.getDate());
    if (lastDayOnly.getTime() < today.getTime()) {
      sheet.getRange(i + 1, activeCol + 1).setValue(false);
      deactivated.push(values[i][nameCol]);
    }
  }

  if (deactivated.length > 0) {
    invalidateEmployeesCache_();
    Logger.log('Deactivated ' + deactivated.length + ' employee(s) past their last working day: ' + deactivated.join(', '));
  }
  return deactivated;
}

/** How many days past an Inactive employee's FirstWorkingDay they still count as a pending hire -- see applyScheduledActivations_. */
var PENDING_HIRE_GRACE_DAYS = 7;

/**
 * True when an Inactive employee's FirstWorkingDay is today, in the future,
 * or only recently past -- i.e. they look like a genuine pending hire rather
 * than someone switched off long after they started. Shared by the
 * activation sweep and isUpcomingHireForMonth_ (Report.gs) so the two can
 * never disagree about who is "pending". Both arguments are date-only.
 */
function isPendingFirstWorkingDay_(firstDayOnly, today) {
  var cutoff = new Date(today.getFullYear(), today.getMonth(), today.getDate() - PENDING_HIRE_GRACE_DAYS);
  return firstDayOnly.getTime() >= cutoff.getTime();
}

/**
 * Scheduled activation sweep: the mirror image of
 * applyScheduledDeactivations_ above -- for every employee still Inactive
 * with a FirstWorkingDay that's arrived, flips Active to TRUE. Lets an
 * admin pre-create someone who hasn't started yet (see menuAddNewEmployee_'s
 * optional start-date prompt) without the Kiosk/Fill Missed Punches/Health
 * Check treating every day before their real start as a missed day.
 *
 * FirstWorkingDay is KEPT after this fires (changed 2026-12-15 -- it used to
 * be cleared, one-shot): it is now the permanent record of when someone
 * started, which the Dashboard's probation badge (probationStatusForMonth_,
 * Report.gs) reads. That removes the old one-shot protection, so "Inactive +
 * a FirstWorkingDay that has arrived" can no longer mean "pending hire" on
 * its own -- an employee an admin switched off by hand-editing Active
 * (without the Deactivate Employee menu, so no LastWorkingDay) would be
 * flipped back on every night forever. Two guards replace it:
 *  - any row with a real LastWorkingDay is skipped, as before;
 *  - a FirstWorkingDay more than PENDING_HIRE_GRACE_DAYS in the past is
 *    treated as history, not a pending hire (isPendingFirstWorkingDay_). A
 *    genuine pre-created hire always activates within a day of the date
 *    arriving; the grace window only exists so a few missed daily runs
 *    don't strand a new hire Inactive. The residual risk is someone hand-
 *    deactivated within that window of their own start date.
 */
function applyScheduledActivations_() {
  ensureColumns_('Employees', ['FirstWorkingDay', 'LastWorkingDay']);
  var sheet = getSheet_('Employees');
  var values = sheet.getDataRange().getValues();
  var headers = values[0];
  var activeCol = headers.indexOf('Active');
  var firstDayCol = headers.indexOf('FirstWorkingDay');
  var lastDayCol = headers.indexOf('LastWorkingDay');
  var nameCol = headers.indexOf('Name');

  var now = new Date();
  var today = new Date(now.getFullYear(), now.getMonth(), now.getDate());

  var activated = [];
  for (var i = 1; i < values.length; i++) {
    if (isTrue_(values[i][activeCol])) continue;
    if (values[i][lastDayCol]) continue;
    var firstDayRaw = values[i][firstDayCol];
    if (!firstDayRaw) continue;
    var firstDay = new Date(firstDayRaw);
    if (isNaN(firstDay.getTime())) continue;
    var firstDayOnly = new Date(firstDay.getFullYear(), firstDay.getMonth(), firstDay.getDate());
    if (firstDayOnly.getTime() > today.getTime()) continue;
    if (!isPendingFirstWorkingDay_(firstDayOnly, today)) continue;
    sheet.getRange(i + 1, activeCol + 1).setValue(true);
    activated.push(values[i][nameCol]);
  }

  if (activated.length > 0) {
    invalidateEmployeesCache_();
    Logger.log('Activated ' + activated.length + ' employee(s) as of their first working day: ' + activated.join(', '));
  }
  return activated;
}

/** Daily trigger target -- runs both lifecycle sweeps, activation then deactivation (order doesn't matter, the two never touch the same row: one only acts on Inactive rows, the other only on Active ones). See setupDailyEmployeeLifecycleTrigger below. */
function applyScheduledEmployeeLifecycleChanges_() {
  applyScheduledActivations_();
  applyScheduledDeactivations_();
}

/**
 * One-off: installs a daily trigger that runs
 * applyScheduledEmployeeLifecycleChanges_ every morning (both the
 * activation and deactivation sweeps). Safe to run more than once --
 * clears any existing trigger for either this function OR the old
 * pre-2026-11-17 target (applyScheduledDeactivations_ alone) first, so a
 * Sheet that already had the old trigger installed gets cleanly migrated
 * instead of ending up with two daily triggers. Must be re-run once from
 * the editor after this change ships for that migration to actually
 * happen -- until then, the old trigger keeps deactivating people fine on
 * its own, it just won't auto-activate anyone's FirstWorkingDay. Run from
 * the editor: select setupDailyEmployeeLifecycleTrigger in the toolbar
 * dropdown, click Run.
 */
function setupDailyEmployeeLifecycleTrigger() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    var handler = t.getHandlerFunction();
    if (handler === 'applyScheduledEmployeeLifecycleChanges_' || handler === 'applyScheduledDeactivations_') {
      ScriptApp.deleteTrigger(t);
    }
  });
  ScriptApp.newTrigger('applyScheduledEmployeeLifecycleChanges_')
    .timeBased()
    .everyDays(1)
    .atHour(2)
    .create();
  Logger.log('Daily employee lifecycle trigger created -- runs every day around 2am, activating anyone past their FirstWorkingDay and deactivating anyone past their LastWorkingDay.');
}

function handleAdminResetCode_(params) {
  if (!checkApiKey_(params.apiKey)) return fail_('unauthorized', 'Invalid API key');
  var admin = requireAdmin_(params.sessionToken);
  if (!admin.ok) return admin.response;

  if (!params.employeeId) return fail_('bad_request', 'employeeId is required');
  var found = findEmployeeRow_(params.employeeId);
  if (!found) return fail_('not_found', 'Username not found');

  var setupCode = randomSetupCode_();
  var salt = randomSalt_();
  var hash = sha256Hex_(setupCode + salt);
  updateEmployeeFields_(found.rowNumber, {
    SetupCodeHash: hash,
    SetupCodeSalt: salt,
    SetupCodeUsed: false
  });
  return ok_({ employeeId: params.employeeId, setupCode: setupCode });
}

/**
 * Kiosk PINs: every employee gets a unique 4-digit code typed on the shared
 * tablet's keypad to check in/out -- no login, no QR. Safe to call anytime;
 * only fills in PINs for rows that don't have one yet, and repairs any PIN
 * that lost a leading zero (e.g. a manual edit turned "0422" into 422). View
 * codes directly in the Employees sheet's KioskPIN column.
 *
 * No longer wired to a menu item -- "Add New Employee..." assigns a PIN at
 * creation time now, so the routine bulk-assignment case doesn't come up
 * anymore. Health Check's checkEmployeesSheet_ detects both problems this
 * still fixes (missing PIN, PIN not 4 digits) and flags them for a manual
 * fix; this function is kept as the one-off repair path for that.
 */
function assignMissingKioskPins_() {
  ensureColumns_('Employees', ['KioskPIN']);

  var sheet = getSheet_('Employees');
  var headers = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];
  var pinCol = headers.indexOf('KioskPIN');
  var idCol = headers.indexOf('EmployeeID');

  // Force plain-text format first, otherwise Sheets auto-converts "0422" to
  // the number 422 and silently drops the leading zero.
  var lastRow = sheet.getLastRow();
  if (lastRow > 1) {
    sheet.getRange(2, pinCol + 1, lastRow - 1, 1).setNumberFormat('@');
  }

  var values = sheet.getDataRange().getValues();

  var used = {};
  for (var i = 1; i < values.length; i++) {
    var existing = String(values[i][pinCol] || '').trim();
    if (existing) used[pad4_(existing)] = true;
  }

  var assigned = 0;
  for (var i = 1; i < values.length; i++) {
    if (!values[i][idCol]) continue;
    var raw = values[i][pinCol];
    var existing = String(raw || '').trim();

    if (existing) {
      var padded = pad4_(existing);
      if (padded !== existing) {
        sheet.getRange(i + 1, pinCol + 1).setValue(padded); // repair a leading zero Sheets stripped earlier
      }
      continue;
    }

    var pin;
    do {
      pin = randomKioskPin_();
    } while (used[pin]);
    used[pin] = true;

    sheet.getRange(i + 1, pinCol + 1).setValue(pin);
    assigned++;
  }
  invalidateEmployeesCache_();
  return assigned;
}

/**
 * One-off: sets the permanent Kiosk Exit PIN. The in-app "Save Exit PIN" field
 * was removed since this is a fixed value now -- run this once from the
 * editor (select setKioskExitPinPermanently, click Run) whenever it needs to
 * change.
 */
function setKioskExitPinPermanently() {
  PropertiesService.getScriptProperties().setProperty('KIOSK_EXIT_PIN', '1357');
  Logger.log('Kiosk exit PIN set to 1357');
}

/** One-off: deletes the old auto-generated "Kiosk PINs" sheet -- no longer created, view codes in Employees instead. */
function deleteKioskPinsSheet() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = ss.getSheetByName('Kiosk PINs');
  if (!sheet) {
    Logger.log('No "Kiosk PINs" sheet found -- nothing to delete.');
    return;
  }
  ss.deleteSheet(sheet);
  Logger.log('Deleted "Kiosk PINs" sheet.');
}

/**
 * One-off: renames every Schedule cell holding one of the old pre-split
 * shift labels to its new name -- "Leave" -> "Annual Leave" and "Half Day
 * Leave" -> "Half Day Annual Leave" -- across every "Schedule YYYY-MM"
 * sheet in the spreadsheet. Exact-string match only, so e.g. "Half Day
 * Sick Leave" cells are never touched by the "Leave" rule. Run manually
 * from the editor: select migrateLeaveToAnnualLeave in the toolbar
 * dropdown, click Run, then check View > Execution log for a per-sheet
 * count of how many cells changed.
 */
function migrateLeaveToAnnualLeave() {
  var RENAMES = { 'Leave': 'Annual Leave', 'Half Day Leave': 'Half Day Annual Leave' };
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheets = ss.getSheets().filter(function (s) { return /^Schedule \d{4}-\d{2}$/.test(s.getName()); });
  var totalChanged = 0;
  sheets.forEach(function (sheet) {
    var lastRow = sheet.getLastRow();
    var lastCol = sheet.getLastColumn();
    if (lastRow < 2 || lastCol < 3) return; // no data rows, or no day columns (cols 1-2 are EmployeeID/Name)

    var range = sheet.getRange(2, 3, lastRow - 1, lastCol - 2);
    var values = range.getValues();
    var changed = 0;
    for (var r = 0; r < values.length; r++) {
      for (var c = 0; c < values[r].length; c++) {
        var renamed = RENAMES[values[r][c]];
        if (renamed) {
          values[r][c] = renamed;
          changed++;
        }
      }
    }
    if (changed > 0) {
      range.setValues(values);
      totalChanged += changed;
      Logger.log(sheet.getName() + ': changed ' + changed + ' cell(s)');
    }
  });
  Logger.log('Done. Total cells changed: ' + totalChanged);
}

/**
 * One-off: issue a fresh setup code for a locked-out employee (e.g. lost/reset
 * device with no admin session to use the in-app "Lost Device" flow). Run
 * manually from the editor: select issueSetupCodeForLockedOutEmployee in the
 * toolbar dropdown, click Run, then check View > Execution log for the code.
 */
function issueSetupCodeForLockedOutEmployee() {
  var employeeId = 'EMP001';
  var found = findEmployeeRow_(employeeId);
  if (!found) throw new Error('Employee not found: ' + employeeId);

  var setupCode = randomSetupCode_();
  var salt = randomSalt_();
  updateEmployeeFields_(found.rowNumber, {
    SetupCodeHash: sha256Hex_(setupCode + salt),
    SetupCodeSalt: salt,
    SetupCodeUsed: false
  });

  Logger.log('New setup code for ' + employeeId + ': ' + setupCode);
}

/**
 * Sets (or changes) the shared password for the Dashboard's "Viewer Access"
 * login. To change it yourself later: edit the value on the line below,
 * then in the Apps Script editor select this function in the dropdown and
 * click Run -- no other code change needed. Leave the value blank ('') and
 * run once to disable Viewer Access entirely.
 */
function setDashboardViewerPassword() {
  var newPassword = '1357';
  PropertiesService.getScriptProperties().setProperty('DASHBOARD_VIEWER_PASSWORD', String(newPassword));
  Logger.log('Dashboard viewer password updated.');
}

/**
 * Same as setDashboardViewerPassword() just above, but for the SEPARATE
 * daily.html-only password (DASHBOARD_VIEWER_PASSWORD_DAILY) -- the one
 * handed out to employees, which (per requireDashboardAccess_'s
 * allowDailyOnly check) can only ever unlock the Daily view, never
 * Monthly/OT-Special. Keep this genuinely different from
 * DASHBOARD_VIEWER_PASSWORD -- reusing the same value here defeats the
 * whole point of having two passwords. Same run-it-yourself pattern: edit
 * the value below, select this function in the Apps Script editor dropdown,
 * click Run. Leave blank ('') and run once to disable daily.html's login
 * entirely.
 */
function setDashboardDailyViewerPassword() {
  var newPassword = '1234';
  PropertiesService.getScriptProperties().setProperty('DASHBOARD_VIEWER_PASSWORD_DAILY', String(newPassword));
  Logger.log('Dashboard daily-only viewer password updated.');
}

/**
 * Sets the script's API key / session secret / QR value. Already run once at
 * project setup -- the real values now live only in Script Properties (Project
 * Settings > Script Properties in the editor), not in source. To rotate a
 * value later: temporarily paste real arguments into a throwaway call to this
 * function, run it once from the editor, then delete that call again before
 * pushing -- never commit real secrets into this file.
 */
function setupScriptProperties(apiKey, sessionSecret, qrValue) {
  PropertiesService.getScriptProperties().setProperties({
    APP_API_KEY: apiKey,
    SESSION_SECRET: sessionSecret,
    EXPECTED_QR_VALUE: qrValue
  });
  Logger.log('Script properties set.');
}

/**
 * One-off migration: adds the columns the setup-code pairing model needs and
 * turns the existing EMP001 test row into the first admin. Run once, from the
 * editor's toolbar dropdown (select migrateToPairingAuth, click Run), after
 * deploying the new Auth.gs/Admin.gs/Code.gs. Logs the setup code to use for
 * EMP001's first pairing -- check View > Logs (or the execution log) after running.
 */
function migrateToPairingAuth() {
  ensureColumns_('Employees', ['SetupCodeHash', 'SetupCodeSalt', 'SetupCodeUsed', 'IsAdmin']);

  var found = findEmployeeRow_('EMP001');
  if (!found) throw new Error('EMP001 not found -- nothing to bootstrap as admin');

  var setupCode = randomSetupCode_();
  var salt = randomSalt_();
  var hash = sha256Hex_(setupCode + salt);
  updateEmployeeFields_(found.rowNumber, {
    SetupCodeHash: hash,
    SetupCodeSalt: salt,
    SetupCodeUsed: false,
    IsAdmin: true
  });

  Logger.log('Bootstrap admin ready. Username: EMP001, setup code: ' + setupCode);
}

/**
 * ONE-OFF cleanup: recomputes Late/OT for every "Schedule YYYY-MM" sheet
 * that exists, same underlying engine as "Recompute Late/OT for One Month" in
 * the menu (recomputeLateAndOt_), just looped across every month in one
 * run instead of one at a time. Written to clear out historical OT values
 * left over from the "OT requires a matching IN" fix (see Kahana investi-
 * gation) across every month at once, not just the current one. Run once
 * from the editor (select recomputeLateAndOtEveryMonthOnce_ in the toolbar
 * dropdown, click Run), read View > Logs, then remove this function again --
 * not meant to stay in the codebase (the menu only keeps the one-month
 * version, the "all months" one was removed as unused).
 */
function recomputeLateAndOtEveryMonthOnce_() {
  var scheduleMatches = SpreadsheetApp.getActiveSpreadsheet()
    .getSheets()
    .map(function (s) { return s.getName().match(/^Schedule (\d{4})-(\d{2})$/); })
    .filter(function (m) { return m; });

  if (scheduleMatches.length === 0) {
    Logger.log('No "Schedule YYYY-MM" sheets found -- nothing to recompute.');
    return;
  }

  var totalIn = 0, totalOut = 0;
  scheduleMatches.forEach(function (m) {
    var year = Number(m[1]);
    var month = Number(m[2]);
    var daysInMonth = new Date(year, month, 0).getDate();
    // No OT-regression check here, unlike the menu's interactive version --
    // this function predates that safeguard (see previewRecomputeLateAndOt_'s
    // own doc comment) and is a one-off cleanup already marked for removal,
    // not worth retrofitting. commitRecomputeResult_ applies the preview
    // exactly as computed, same as this function's own original behavior.
    var preview = previewRecomputeLateAndOt_(year, month, 1, daysInMonth);
    commitRecomputeResult_(preview);
    totalIn += preview.inRowsUpdated;
    totalOut += preview.outRowsUpdated;
    Logger.log(m[0] + ': ' + preview.inRowsUpdated + ' IN row(s), ' + preview.outRowsUpdated + ' OUT row(s) updated.');
  });

  refreshLiveReportSheet_();
  refreshLiveSummarySheet_();

  Logger.log('Done. Recomputed ' + scheduleMatches.length + ' month(s). Total: ' + totalIn + ' IN row(s), ' + totalOut + ' OUT row(s) updated. Report and Summary tabs refreshed.');
}
