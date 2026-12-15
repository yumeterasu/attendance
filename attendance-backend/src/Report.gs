/**
 * Monthly attendance report. The app-driven "generate a new Report YYYY-MM
 * tab" flow was replaced by the permanent live "Report" sheet (Year/Month
 * dropdowns, see setupLiveReportSheet / refreshLiveReportSheet_ below), which
 * both share writeMonthlyReportData_ for the actual table-building.
 */

/**
 * Picks and orders the employees a monthly report table should show --
 * factored out of writeMonthlyReportData_ so continueAllEmployeesReportBatch_
 * can walk the exact same roster, in the exact same order, one PDF per
 * employee, without the two ever being able to silently disagree on "who's
 * included" or "in what order" (a real risk if this logic were duplicated).
 *
 * onlyEmployeeId (optional): see writeMonthlyReportData_'s own doc comment.
 */
function getSortedReportEmployees_(logsByEmployee, onlyEmployeeId) {
  // Show an employee if they're currently Active, or they have any
  // attendance data this month (e.g. someone who left mid-month still needs
  // to show up for the month they actually worked) -- otherwise a departed
  // employee would clutter every future month's report forever. Skipped
  // entirely when onlyEmployeeId is given -- see writeMonthlyReportData_'s
  // doc comment.
  var employees = getAllEmployees_().filter(function (emp) {
    if (onlyEmployeeId) return String(emp.EmployeeID) === String(onlyEmployeeId);
    return isTrue_(emp.Active) || !!logsByEmployee[emp.EmployeeID];
  });

  // Order: Japanese staff first, then Thai staff who did any OT this month,
  // then everyone else -- Employee ID order within each group.
  return employees.slice().sort(function (a, b) {
    var groupA = reportSortGroup_(a, logsByEmployee[a.EmployeeID]);
    var groupB = reportSortGroup_(b, logsByEmployee[b.EmployeeID]);
    if (groupA !== groupB) return groupA - groupB;
    return String(a.EmployeeID).localeCompare(String(b.EmployeeID));
  });
}

/**
 * One compact line -- Late days / OT / Over Break days / Special Allowance --
 * for one employee's one month. Written by the PDF-generating callers
 * (generateEmployeeReportPdf_, Menu.gs; buildEmployeeReportPdfBlob_ below)
 * as a plain text line ABOVE the bordered day table, between the title and
 * the table itself -- not as a row inside writeMonthlyReportData_'s table,
 * which would otherwise stretch that table's own bordered box by one row
 * for no table-shaped reason. Same wording/unit choice (otUnitForDepartment_)
 * as the Kiosk's own My Schedule stat boxes and the Dashboard, so "OT" means
 * the same thing and uses the same unit everywhere an admin or employee
 * might compare the two.
 *
 * Uses getEffectiveMonthTotals_ (HistoricalSummary.gs), not sumMonthTotals_
 * directly, so a month with no real AttendanceLog/Schedule data for this
 * employee falls back to their Historical Summary row -- see that
 * function's own doc comment for the precedence rule. The day-by-day table
 * below this line (writeMonthlyReportData_) is NOT similarly backfilled --
 * Historical Summary has no day-level detail -- so a backfilled month's PDF
 * shows real totals here but a blank table underneath, same as any other
 * data-free month looks today. Special Allowance stays untouched by this --
 * always from the Allowances sheet only, same as every other view.
 *
 * The OT segment also shows the priced Baht figure in parentheses (same
 * totals.otPay the Summary tab's "OT Pay (Baht)" column uses, so the two
 * can never disagree for the same employee/month) -- omitted entirely when
 * otPay is '' (not eligible, e.g. Thai staff with no Salary on file for
 * this month), same "blank means not eligible" convention as everywhere
 * else OT Pay is shown.
 *
 * otEligibleThisMonth: this employee's per-month "OT Eligible" value from
 * the "Salary YYYY-MM" sheet (getOtEligibilityForMonth_, Attendance.gs),
 * already resolved by the caller -- passed straight through to
 * getEffectiveMonthTotals_, same as salaryForMonth.
 *
 * A 5th segment, Unpaid Leave Deduction, is appended the same way the OT
 * segment's Baht figure is -- omitted entirely (not shown as "0 Baht")
 * when totals.unpaidLeaveDeduction is '' (no Salary on file this month,
 * or a Japanese employee -- see computeUnpaidLeaveDeduction_, Report.gs,
 * for why Japanese is unconditionally '' until its own formula is
 * decided), shown even at 0 Baht otherwise, same as Special Allowance.
 *
 * Days Worked leads the line (added 2026-12-03, live feedback -- the PDF
 * previously had no single figure summarizing attendance itself, only
 * Late/OT/Over Break/Allowance) -- same totals.daysWorked figure and same
 * "Days Worked" wording as the Summary tab column and the Kiosk's own My
 * Schedule stat box, so it can never disagree with either.
 *
 * Every Baht figure here (OT pay, Special Allowance, Unpaid Leave
 * Deduction) is run through formatMoneyWithCommas_ (added same day) --
 * round2_ alone reads fine for a small amount but gets hard to scan once a
 * month's OT pay runs into the thousands, which is the normal case here,
 * not an edge case.
 *
 * Each segment's own internal spaces are non-breaking (U+00A0, via nbsp_
 * below) -- this line sits in a WRAPPED cell (writeMonthlyReportData_'s
 * setWrap(true) on this same range), and once "Days Worked" lengthened it
 * (2026-12-03), a long employee's line started wrapping mid-segment --
 * e.g. "...Special" on one line and "Allowance 2,250 Baht" on the next,
 * read as confusing by an admin since it looks like two different figures
 * (real feedback, screenshot of exactly this). Only the "   |   " separator
 * between segments keeps ordinary breakable spaces, so a forced wrap can
 * only ever land between two whole segments, never inside one.
 */
function nbsp_(s) {
  return String(s).replace(/ /g, ' ');
}

function buildEmployeeReportSummaryLine_(emp, dayLogs, scheduledShiftsForEmployee, daysInMonth, allowances, salaryForMonth, scheduledShiftsForMonth, historicalByEmployee, otEligibleThisMonth) {
  var totals = getEffectiveMonthTotals_(emp, dayLogs, scheduledShiftsForEmployee, daysInMonth, salaryForMonth, scheduledShiftsForMonth, historicalByEmployee, otEligibleThisMonth);
  var otUnit = otUnitForDepartment_(emp.Department);
  var otText = otUnit === 'minutes'
    ? totals.otMinutesTotal + ' min'
    : totals.otQuartersTotal + ' quarter' + (totals.otQuartersTotal === 1 ? '' : 's');
  if (totals.otPay !== '') otText += ' (' + formatMoneyWithCommas_(totals.otPay) + ' Baht)';

  var segments = [
    'Days Worked ' + totals.daysWorked + ' day' + (totals.daysWorked === 1 ? '' : 's'),
    'Late ' + totals.lateCount + ' day' + (totals.lateCount === 1 ? '' : 's'),
    'OT ' + otText,
    'Over Break ' + totals.overCount + ' day' + (totals.overCount === 1 ? '' : 's'),
    'Special Allowance ' + formatMoneyWithCommas_(sumRoundedAllowances_(allowances)) + ' Baht'
  ];
  if (totals.unpaidLeaveDeduction !== '') {
    segments.push('Unpaid Leave Deduction ' + formatMoneyWithCommas_(totals.unpaidLeaveDeduction) + ' Baht');
  }
  return segments.map(nbsp_).join('   |   ');
}

/**
 * Adds thousand separators to a money figure for display (e.g. 7372.05 ->
 * "7,372.05") without touching its actual numeric value anywhere it's
 * stored or summed -- only ever applied right at the point a figure is
 * concatenated into a human-facing string like buildEmployeeReportSummaryLine_'s
 * line above. Assumes a non-negative amount (every caller here is a Baht
 * total that's always >= 0) -- doesn't special-case a leading minus sign.
 */
function formatMoneyWithCommas_(n) {
  var parts = String(n).split('.');
  parts[0] = parts[0].replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return parts.join('.');
}

/**
 * Writes the report table (employee blocks, colors, borders) into `sheet`
 * starting at `startRow`, column 1. Shared by the one-off "Report YYYY-MM"
 * generator and the permanent live "Report" sheet (see refreshLiveReportSheet_).
 *
 * onlyEmployeeId (optional) restricts the table to just that one employee,
 * regardless of Active status or whether they have any data this month --
 * used by menuPrintEmployeeReport_ to print a single person's month on
 * demand, bypassing the normal "Active, or has data" filter below (a
 * deliberately-requested reprint should still show a genuinely blank month
 * for that person, not silently produce nothing).
 *
 * includeSummaryBlock (optional) adds the itemized Allowance lines+total
 * below each employee's day table -- used by both menuPrintEmployeeReport_
 * (single person) and buildEmployeeReportPdfBlob_ (everyone, via
 * continueAllEmployeesReportBatch_), never by the live "Report" sheet or
 * the yearly "All" view, which would otherwise repeat the same totals the
 * "Summary" sheet already shows once per employee, for no reason, on every
 * dropdown change. The Late/OT/Over Break/Special Allowance summary LINE
 * itself is NOT written here -- both of those same callers write it
 * themselves, above this function's table, via
 * buildEmployeeReportSummaryLine_ (see its own doc comment for why).
 *
 * precomputedScheduledShiftsForMonth/precomputedAllowancesByEmployee
 * (optional) -- same "pass it in once, skip the fresh read" reasoning as
 * precomputedLogsByEmployee above, specifically for
 * buildEmployeeReportPdfBlob_'s continueAllEmployeesReportBatch_ loop,
 * which otherwise calls this function once per employee: without these,
 * EVERY one of those calls would independently re-read the whole Schedule
 * sheet and the whole Allowances sheet from scratch just to pull out one
 * employee's slice, scaling with roster size for no reason.
 */
function writeMonthlyReportData_(sheet, startRow, year, month, precomputedLogsByEmployee, onlyEmployeeId, includeSummaryBlock, precomputedScheduledShiftsForMonth, precomputedAllowancesByEmployee) {
  var tz = Session.getScriptTimeZone();
  var daysInMonth = new Date(year, month, 0).getDate();
  // Omit precomputedLogsByEmployee (undefined) to keep the old single-call
  // behavior -- writeYearlyReportData_ passes it in instead, since reading
  // AttendanceLog fresh here once per fiscal month (12x) would mean the
  // whole sheet gets re-read 12 times over for one "All" refresh.
  var logsByEmployee = precomputedLogsByEmployee !== undefined ? precomputedLogsByEmployee : getMonthLogsByEmployee_(year, month);
  // Whatever's scheduled that day always shows in the Shift column, even
  // with zero AttendanceLog rows for it -- Leave/Holiday/Half Day labels,
  // a normal shift name, all of it. Read the Schedule sheet once so every
  // day can be filled in this way without a per-cell lookup. Time In/Out
  // stay blank either way when there's no real IN, so a genuinely forgotten
  // clock-in still visibly stands out (just via the blank times now,
  // instead of a blank Shift cell too).
  var scheduledShiftsForMonth = precomputedScheduledShiftsForMonth !== undefined ? precomputedScheduledShiftsForMonth : getScheduledShiftsForMonth_(year, month);

  var employees = getSortedReportEmployees_(logsByEmployee, onlyEmployeeId);

  var COLS = 10; // Date, Day, Time In, Time Out, Shift, Late, OT (min), OT (Quarter), Break (min), Over
  var rows = [];
  var backgrounds = [];
  var fontColors = [];
  var fontWeights = [];
  var blankRowColors = new Array(COLS).fill(null);
  var headerRowColors = new Array(COLS).fill('#d5a6bd'); // name row + column-title row of each employee block
  var nameRowBackgrounds = headerRowColors.slice();
  nameRowBackgrounds[0] = '#ffffff'; // Name
  nameRowBackgrounds[1] = '#ffffff'; // Department
  var nameRowFontWeights = blankRowColors.slice();
  nameRowFontWeights[0] = 'bold'; // Name
  nameRowFontWeights[1] = 'bold'; // Department
  var employeeBlocks = []; // {startRow, endRow}, 1-indexed sheet rows, for the grid border

  employees.forEach(function (emp) {
    var blockStartRow = startRow + rows.length;
    var dayLogs = logsByEmployee[emp.EmployeeID] || {};
    // Read once per employee, reused for the itemized Allowance lines below
    // (and by the caller for the summary line written above the table --
    // see buildEmployeeReportSummaryLine_'s own doc comment -- so the two
    // can never show different totals for the same employee/month). Pulled
    // from precomputedAllowancesByEmployee when the caller already read the
    // whole Allowances sheet once (continueAllEmployeesReportBatch_'s loop),
    // falling back to a fresh per-employee read otherwise
    // (menuPrintEmployeeReport_, which only ever needs the one employee).
    var allowances = includeSummaryBlock
      ? (precomputedAllowancesByEmployee !== undefined
        ? (precomputedAllowancesByEmployee[emp.EmployeeID] || [])
        : getAllowancesForEmployeeMonth_(emp.EmployeeID, year, month))
      : [];

    // Name + Department as ONE string, not two separate cells -- columns A+B
    // get merged into a single cell for this row further down (right after
    // the border pass below), specifically so a long name ("PINGPONG
    // (EMP010)") no longer forces column A (Date) wide just to avoid
    // clipping against Department sitting in column B on this one row. See
    // this function's own notes on that merge for why.
    rows.push([emp.Name + ' (' + emp.EmployeeID + ')    ' + emp.Department, '', '', '', '', '', '', '', '', '']);
    backgrounds.push(nameRowBackgrounds.slice());
    fontColors.push(blankRowColors.slice());
    fontWeights.push(nameRowFontWeights.slice());

    rows.push(['Date', 'Day', 'Time In', 'Time Out', 'Shift', 'Late', 'OT (min)', 'OT (Quarter)', 'Break (min)', 'Over']);
    backgrounds.push(headerRowColors.slice());
    fontColors.push(blankRowColors.slice());
    fontWeights.push(blankRowColors.slice());

    for (var d = 1; d <= daysInMonth; d++) {
      var date = new Date(year, month - 1, d);
      var dayEntry = dayLogs[d];
      var timeIn = dayEntry && dayEntry.timeIn ? Utilities.formatDate(dayEntry.timeIn, tz, 'HH:mm') : '';
      var timeOut = dayEntry && dayEntry.timeOut ? Utilities.formatDate(dayEntry.timeOut, tz, 'HH:mm') : '';
      var shift = dayEntry ? dayEntry.shift : '';
      var scheduledShift = scheduledShiftsForMonth[emp.EmployeeID] && scheduledShiftsForMonth[emp.EmployeeID][d];
      if (isEventShift_(scheduledShift)) {
        // Same "fill in only the missing side" rule as buildMyAttendanceDays_
        // (Attendance.gs) applies for the Kiosk's own My Schedule view --
        // kept as two independent implementations (different branch shapes)
        // rather than one shared helper, so if this rule ever needs to
        // change, update both.
        //
        // An Event day always reads as the clean official hours for
        // whichever side (Time In, Time Out, or both) has no real punch to
        // show -- nobody clocked at all, a stray OUT with no matching IN
        // (an offline-sync edge case, a backdated OUT, etc. -- dayEntry.shift
        // would otherwise come back blank here too, since Shift only ever
        // gets recorded on the IN row -- see aggregateMonthLogs_), OR an IN
        // with no OUT yet (forgot to tap out). Same "same result either way"
        // rule sumMonthTotals_ already enforces for the Days Worked/Late/OT
        // totals below.
        //
        // Each side is filled in INDEPENDENTLY -- a real punch on either
        // side must never be overwritten by the synthetic value just because
        // the OTHER side is missing (an earlier version of this branch only
        // synthesized when timeIn was missing, which then replaced a real
        // Time Out too on a stray-OUT-only day -- silently discarding it
        // from the display, even though the row still had it safely stored
        // in AttendanceLog itself).
        //
        // Deliberately isEventShift_ here, NOT the wider isNoLateNoOtShift_ --
        // Special must NEVER have this branch fabricate a synthetic time on
        // either side. On the END day of an overnight Special Shift there's
        // no real IN either, but there usually IS a real OUT (dayEntry.timeOut,
        // already captured into the `timeOut` var above); Special's whole
        // design point is that the REAL tap time is always what's recorded
        // and shown, unlike Event's "always the clean official hours" rule.
        // That day falls through to the branch below instead, which leaves
        // the already-real timeIn/timeOut alone.
        // !timeIn/!timeOut (not re-deriving from dayEntry again) -- both
        // locals were already computed as '' in exactly these same cases
        // two lines above, so this is the one place that needs to agree
        // with itself if that computation ever changes.
        if (!timeIn) {
          shift = scheduledShift;
          var startTime = getShiftStartTime_(scheduledShift);
          if (startTime) timeIn = minutesToHHMM_(startTime.hour * 60 + startTime.minute);
        }
        if (!timeOut) {
          var endTime = getShiftEndTime_(scheduledShift);
          if (endTime) timeOut = minutesToHHMM_(endTime.hour * 60 + endTime.minute);
        }
      } else if ((!dayEntry || !dayEntry.timeIn) && scheduledShift) {
        // Any other scheduled value (a normal shift name, Leave, Holiday,
        // Half Day Annual/Sick Leave, a Special Shift's END day, ...) with no
        // real IN that day -- still show it in the Shift column for
        // reference. Time In stays blank (no real IN that day, same as
        // always); Time Out stays whatever real data was already captured
        // above (dayEntry.timeOut) -- blank for a genuine missed clock-in,
        // but a real timestamp for a Special Shift's END day, where the
        // employee's actual OUT tap must never be silently replaced.
        shift = scheduledShift;
      }
      // isNoLateNoOtShift_ overrides a stale stored Late/OT the same way
      // sumMonthTotals_ already does unconditionally from the CURRENT
      // schedule -- without this, a day relabeled Event/Special AFTER a
      // late/OT punch would still show Late or an OT number here (straight
      // off the stored AttendanceLog columns) until an admin remembers to
      // run "Recompute Late/OT for One Month", disagreeing with the Days
      // Worked/Late/OT totals below in the meantime.
      var isEventDay = isNoLateNoOtShift_(scheduledShift);
      var isLateDay = !!(dayEntry && dayEntry.late) && !isEventDay;
      var late = isLateDay ? 'Late' : '';
      var otMinutes = (dayEntry && dayEntry.otMinutes && !isEventDay) ? dayEntry.otMinutes : '';
      var otQuarters = (dayEntry && dayEntry.otQuarters && !isEventDay) ? dayEntry.otQuarters : '';
      // Visibility only, same as the Kiosk Break feature itself -- real
      // total minutes across every completed break that day (see
      // aggregateMonthLogs_'s breakMinutes pairing), never adjusted by
      // isEventDay/Late/OT the way the columns above are, since break time
      // was never part of the Late/OT/Event rules to begin with.
      var breakMinutes = (dayEntry && dayEntry.breakMinutes) ? dayEntry.breakMinutes : '';
      // Same "visibility only, never Event-adjusted" reasoning as
      // breakMinutes above -- a break over budget is a break over budget
      // regardless of what the day was scheduled as.
      var isOverDay = !!(dayEntry && dayEntry.breakMinutes > DAILY_BREAK_BUDGET_MINUTES);
      var over = isOverDay ? 'Over' : '';
      rows.push([
        Utilities.formatDate(date, tz, 'dd/MM/yyyy'),
        Utilities.formatDate(date, tz, 'EEEE'),
        timeIn,
        timeOut,
        shift,
        late,
        otMinutes,
        otQuarters,
        breakMinutes,
        over
      ]);

      // Same weekend tint as the Schedule sheet: Saturday #cfe2f3, Sunday #f4cccc.
      var dayOfWeek = date.getDay(); // 0 = Sunday, 6 = Saturday
      var rowColor = dayOfWeek === 6 ? '#cfe2f3' : dayOfWeek === 0 ? '#f4cccc' : null;
      var rowBg = new Array(COLS).fill(rowColor);
      var rowFont = new Array(COLS).fill(null);
      if (isLateDay) {
        // Late (column F) stands out red-on-white regardless of weekend tint.
        rowBg[5] = '#c0392b';
        rowFont[5] = '#ffffff';
      }
      if (isOverDay) {
        // Over (column J, the 10th) gets the same red-on-white treatment.
        rowBg[9] = '#c0392b';
        rowFont[9] = '#ffffff';
      }
      backgrounds.push(rowBg);
      fontColors.push(rowFont);
      fontWeights.push(blankRowColors.slice());
    }

    // Special Allowance line items -- only for a print PDF (includeSummaryBlock
    // set, whether single-employee or the all-employees bulk PDF), never for
    // the full-roster live Report sheet refresh, which already lists every
    // employee's every day and doesn't need this extra block repeated for the
    // whole staff on every dropdown change. Each entry keeps its own
    // admin-chosen label (getAllowancesForEmployeeMonth_, Allowances.gs) so
    // e.g. a rice allowance and a tip bonus the same month both show up by
    // name, with a total line -- deliberately placed below the day table and
    // never combined with the OT (min)/OT (Quarter) columns above, so it
    // reads as a clearly separate figure. Reuses `allowances` (read once
    // above) rather than re-querying the Allowances sheet a second time for
    // the same employee/month.
    if (includeSummaryBlock) {
      if (allowances.length > 0) {
        allowances.forEach(function (a) {
          // Round for display -- same per-entry rounding sumRoundedAllowances_
          // (Allowances.gs) applies before summing below, so the itemized
          // lines here always visibly add up to the Total line's figure.
          var allowanceRow = new Array(COLS).fill('');
          allowanceRow[0] = a.label + ': ' + round2_(a.amount) + ' Baht';
          rows.push(allowanceRow);
          backgrounds.push(blankRowColors.slice());
          fontColors.push(blankRowColors.slice());
          fontWeights.push(blankRowColors.slice());
        });
        // sumRoundedAllowances_ (Allowances.gs) owns the "round each entry,
        // then sum" rule in exactly one place -- same helper the Summary
        // sheet and Dashboard use, so this Total can never quietly disagree
        // with those for the same employee/month.
        var totalRow = new Array(COLS).fill('');
        totalRow[0] = 'Total Special Allowance: ' + sumRoundedAllowances_(allowances) + ' Baht';
        rows.push(totalRow);
        backgrounds.push(blankRowColors.slice());
        fontColors.push(blankRowColors.slice());
        var totalRowFontWeights = blankRowColors.slice();
        totalRowFontWeights[0] = 'bold';
        fontWeights.push(totalRowFontWeights);
      }
    }

    employeeBlocks.push({ startRow: blockStartRow, endRow: startRow + rows.length - 1 });

    rows.push(new Array(COLS).fill(''));
    backgrounds.push(blankRowColors.slice());
    fontColors.push(blankRowColors.slice());
    fontWeights.push(blankRowColors.slice());
  });

  if (rows.length > 0) {
    // Force column A to plain text before writing -- otherwise Sheets
    // auto-parses date-like strings such as "05/07/2026" as an actual date
    // (ambiguous day<=12 could be read as month) and re-displays it in its
    // own default format, while "13/07/2026" can't be misread as a month so
    // it's left as literal text -- the exact same class of bug as Kiosk PINs
    // losing a leading zero. Plain text stops Sheets from ever touching it.
    sheet.getRange(startRow, 1, rows.length, 1).setNumberFormat('@');
    // Time In/Time Out (columns 3/4) need the exact same treatment, for the
    // exact same reason -- "07:49" is just as valid a time-literal to Sheets
    // as a date-literal is, so without this a cell whose number format
    // happens to still be "Automatic" (inherited from whatever was last
    // written at that row/column before this refresh -- refreshLiveReportSheet_'s
    // own clear pass resets content/background/font but never number
    // format) gets re-parsed into a real time value and redisplayed in
    // Sheets' own default time format (no leading zero, e.g. "7:40"), while
    // a neighboring cell that happened to already be Plain Text keeps
    // showing the literal string exactly as written ("07:49") -- the
    // inconsistent leading-zero mix an admin actually saw in production on
    // this very column, 2026-11-06.
    sheet.getRange(startRow, 3, rows.length, 2).setNumberFormat('@');
    sheet.getRange(startRow, 1, rows.length, COLS).setValues(rows);
    sheet.getRange(startRow, 1, rows.length, COLS).setBackgrounds(backgrounds);
    sheet.getRange(startRow, 1, rows.length, COLS).setFontColors(fontColors);
    sheet.getRange(startRow, 1, rows.length, COLS).setFontWeights(fontWeights);

    // Full grid border around each employee's block (name/dept header, column
    // header, and every day row) -- matches the border the admin drew by hand.
    employeeBlocks.forEach(function (block) {
      sheet
        .getRange(block.startRow, 1, block.endRow - block.startRow + 1, COLS)
        .setBorder(true, true, true, true, true, true, 'black', SpreadsheetApp.BorderStyle.SOLID);
    });

    // Merge columns A+B on each employee's Name/Department row
    // (block.startRow) into one cell -- can't be expressed in the bulk
    // setValues/setBackgrounds calls above, so it's its own small pass.
    // This is the actual fix for the Date column rendering too wide:
    // without it, Name+Department live in two separate, unmerged cells
    // (column A/B), and since Department (column B) is never blank on this
    // row, a long name ("PINGPONG (EMP010)") can't overflow into it and
    // forces column A wide enough to fit the whole name -- which then makes
    // every DATE row below inherit that same oversized column, even though
    // a date only ever needs ~10 characters. Merging spreads Name+Department
    // across both columns together instead, so column A's own width ends up
    // driven by Date's real content, not Name's.
    employeeBlocks.forEach(function (block) {
      sheet.getRange(block.startRow, 1, 1, 2).merge().setWrap(true);
    });
  }
  // Plain autoResizeColumns, not autoResizeColumnsWithPadding_ -- the extra
  // +16px/column padding that helper adds was tried here to give the table
  // "more room to breathe" per earlier feedback, but on the live Report
  // sheet it just made every column visibly looser/less compact than
  // before, which a later look at the real result asked to undo. The
  // column-width caps below (Date/Shift) still apply on top of this, so
  // those two specific columns stay safely bounded either way.
  sheet.autoResizeColumns(1, COLS);
  // Cap Date's (column 1) width directly rather than continuing to guess at
  // what's inflating autoResizeColumns' measurement there -- the
  // Name/Department merge above did NOT fix this in practice (a real
  // exported PDF still showed Date too wide), so something else -- most
  // likely the title and summary lines written by the caller at rows 1-2
  // (generateEmployeeReportPdf_/buildEmployeeReportPdfBlob_), both merged
  // across all 10 columns -- is still influencing it, regardless of their
  // .setWrap(true): wrap only controls whether text WRAPS once a width is
  // already decided, not whether autoResizeColumns considers the text's
  // natural unwrapped length when deciding that width in the first place.
  // This caps rather than forces a fixed width (only shrinks column 1 if
  // auto-size left it wider than 150px, never narrows it below that), and
  // ONLY touches column 1 -- a previous attempt forced BOTH Date and Day
  // down to a tight ~90px each and made the whole table vanish from the
  // export (suspected: fitw=true scaling the table up by a much larger
  // factor once the total width shrank a lot, pushing content past page 1)
  // -- this is a single, much smaller, one-column change to reduce that risk.
  if (sheet.getColumnWidth(1) > 150) sheet.setColumnWidth(1, 150);
  // Same reasoning, column 5 (Shift) -- capped shrink-only so a month with
  // an unusually long shift string ("Special 10:00-19:00") can't make that
  // one PDF render at a visibly different scale than any other, since the
  // export scales the whole table to fill the page width (fitw=true) and a
  // wider natural table changes that scale factor.
  if (sheet.getColumnWidth(5) > 180) sheet.setColumnWidth(5, 180);
  return rows.length; // lets writeYearlyReportData_ know where the next month's block should start
}

/** Report ordering group: 0 = Japanese, 1 = non-Japanese with any OT quarters this month, 2 = everyone else. */
function reportSortGroup_(emp, dayLogs) {
  if (emp.Department === 'Japanese') return 0;
  for (var day in dayLogs) {
    if (dayLogs[day].otQuarters) return 1;
  }
  return 2;
}

/**
 * Core of generateEmployeeReportPdf_ (Menu.gs) and
 * continueAllEmployeesReportBatch_ below: builds one employee's report on a
 * throwaway sheet (always deleted before this returns, success or failure),
 * exports it as PDF via Sheets' own export endpoint, and returns the PDF as
 * a Blob -- nothing saved to Drive here, that's left to the caller, since
 * the two callers want different things done with it (one named file vs.
 * saved into a job's scratch folder, to be bundled into a ZIP with
 * everyone else's once the whole background job finishes).
 *
 * precomputed* (all optional) -- same "pass it in once, skip the fresh
 * read" reasoning as writeMonthlyReportData_'s own precomputed params.
 * continueAllEmployeesReportBatch_ calls this once per employee in its
 * batch and would otherwise re-read the whole AttendanceLog/Schedule/
 * Allowances/Salary/Historical Summary sheets from scratch every single
 * time; generateEmployeeReportPdf_ (one person) omits them and lets this
 * read fresh, same as always.
 */
function buildEmployeeReportPdfBlob_(employee, year, month, precomputedLogsByEmployee, precomputedScheduledShiftsForMonth, precomputedAllowancesByEmployee, precomputedSalaryByEmployee, precomputedHistoricalByEmployee, precomputedOtEligibilityByEmployee) {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  // Random suffix, not just the timestamp -- continueAllEmployeesReportBatch_
  // calls this in a tight loop where two calls can land in the same
  // millisecond, which would otherwise collide on the sheet name.
  var tempName = '_PrintReportTemp_' + new Date().getTime() + '_' + Math.floor(Math.random() * 1e6);
  var sheet = ss.insertSheet(tempName);

  try {
    var tz = Session.getScriptTimeZone();
    // Full name (when typed in) sits right after the nickname rather than
    // replacing it -- the nickname is what everyone in the office actually
    // calls this person, the full name is what a printed record handed to
    // payroll/HR needs; see employeeFullName_ for why the two stay separate.
    var fullName = employeeFullName_(employee);
    var headerLabel = employee.Name + (fullName ? ' - ' + fullName : '') +
      ' (' + employee.EmployeeID + ') -- ' +
      Utilities.formatDate(new Date(year, month - 1, 1), tz, 'MMMM yyyy');
    // setWrap so a long name doesn't force column A wide enough to unbalance
    // the table below it -- writeMonthlyReportData_'s own autoResizeColumns
    // call measures column A across the whole sheet, header row included,
    // and an unwrapped long single line would otherwise win that measurement.
    sheet.getRange(1, 1, 1, 10).merge().setValue(headerLabel).setFontWeight('bold').setFontSize(14).setWrap(true); // 10 = writeMonthlyReportData_'s COLS

    var logsByEmployee = precomputedLogsByEmployee !== undefined ? precomputedLogsByEmployee : getMonthLogsByEmployee_(year, month);
    var scheduledShiftsForMonth = precomputedScheduledShiftsForMonth !== undefined ? precomputedScheduledShiftsForMonth : getScheduledShiftsForMonth_(year, month);
    var allowancesByEmployee = precomputedAllowancesByEmployee !== undefined ? precomputedAllowancesByEmployee : getAllowancesForMonth_(year, month);
    var salaryByEmployee = precomputedSalaryByEmployee !== undefined ? precomputedSalaryByEmployee : getSalaryForMonth_(year, month);
    var historicalByEmployee = precomputedHistoricalByEmployee !== undefined ? precomputedHistoricalByEmployee : getHistoricalSummaryForMonth_(year, month);
    var otEligibilityByEmployee = precomputedOtEligibilityByEmployee !== undefined ? precomputedOtEligibilityByEmployee : getOtEligibilityForMonth_(year, month);
    var daysInMonth = new Date(year, month, 0).getDate();
    // Summary line (Late/OT/Over Break/Special Allowance) goes ABOVE the
    // bordered day table, row 2, not as a row inside it -- see
    // buildEmployeeReportSummaryLine_'s own doc comment for why.
    var summaryLine = buildEmployeeReportSummaryLine_(
      employee,
      logsByEmployee[employee.EmployeeID] || {},
      scheduledShiftsForMonth[employee.EmployeeID],
      daysInMonth,
      allowancesByEmployee[employee.EmployeeID] || [],
      salaryByEmployee[employee.EmployeeID],
      scheduledShiftsForMonth,
      historicalByEmployee,
      otEligibilityByEmployee[employee.EmployeeID] !== false
    );
    // setWrap -- same reasoning as the title row above.
    sheet.getRange(2, 1, 1, 10).merge().setValue(summaryLine).setFontWeight('bold').setBackground('#fff2cc').setWrap(true); // light amber -- distinct "at a glance" caption line, outside the table's own border

    writeMonthlyReportData_(sheet, 4, year, month, logsByEmployee, employee.EmployeeID, true, scheduledShiftsForMonth, allowancesByEmployee);
    SpreadsheetApp.flush(); // commit the sheet's real content/sizing before exporting it

    var exportUrl = 'https://docs.google.com/spreadsheets/d/' + ss.getId() + '/export' +
      '?format=pdf&gid=' + sheet.getSheetId() +
      '&size=A4&portrait=true&fitw=true' +
      '&top_margin=0.4&bottom_margin=0.4&left_margin=0.4&right_margin=0.4' +
      '&sheetnames=false&printtitle=false&pagenumbers=false&gridlines=false&fzr=false';
    var response = UrlFetchApp.fetch(exportUrl, {
      headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() },
      muteHttpExceptions: true
    });
    // The export endpoint isn't a documented API -- an insufficient token or
    // a Google-side hiccup can come back as a 200 with an HTML error/sign-in
    // page instead of a real PDF. Check both the status and the content type
    // before trusting the blob, instead of silently saving garbage as a
    // ".pdf" and telling the admin it's ready.
    var contentType = response.getHeaders()['Content-Type'] || '';
    if (response.getResponseCode() !== 200 || contentType.indexOf('pdf') === -1) {
      throw new Error('Export endpoint returned ' + response.getResponseCode() + ' (' + contentType + ') instead of a PDF for ' + employee.Name + ' -- try again in a moment.');
    }

    return response.getBlob();
  } finally {
    // Runs even if the export above throws -- the throwaway sheet never
    // sticks around either way, so there's never a stray tab for anyone to
    // have to notice and clean up by hand. Wrapped in a retry
    // (retryTransientSheetsError_ below) because this exact call is where a
    // real production failure struck (Execution log: "Service Spreadsheets
    // timed out" thrown from this deleteSheet, 2026-10-27) -- the export
    // above had almost certainly already succeeded by that point, but a
    // JS `finally` that throws replaces whatever the `try` block returned,
    // so one transient hiccup on CLEANUP alone was silently turning an
    // otherwise-successful PDF into a reported failure for that employee.
    retryTransientSheetsError_(function () { ss.deleteSheet(sheet); });
  }
}

/**
 * Retries fn() up to maxAttempts times (default 3), but ONLY for the
 * specific "Service Spreadsheets timed out..." class of error -- confirmed
 * from this spreadsheet's own Execution log to be a genuinely transient
 * Google-infrastructure hiccup, not a bug in the calling code: it has
 * independently struck buildEmployeeReportPdfBlob_, buildSalarySheet_, and
 * guardedMenuCreateScheduleAndSalarySheets_ (Menu.gs) on different days,
 * each succeeding on a plain retry -- which is why both builder calls in
 * menuCreateScheduleAndSalarySheets_ are now wrapped in this directly,
 * instead of relying on an admin noticing and re-running by hand. Any other
 * error is rethrown immediately on the first attempt -- this is deliberately
 * not a general-purpose "retry anything" wrapper, since most errors here (a
 * real data problem, a bad argument) would just fail identically three
 * times slower.
 *
 * Backoff doubles each time (2s, 4s, 8s, 16s...) rather than growing
 * linearly -- switched 2026-12-04 alongside raising
 * menuCreateScheduleAndSalarySheets_'s own attempts to 5, since admins were
 * still regularly needing a second manual click there: a sustained Google
 * hiccup tends to outlast a couple of seconds, so later attempts need to
 * wait progressively longer to actually ride it out. For the default 3
 * attempts this is still exactly 2s then 4s, so every other caller's timing
 * is unchanged.
 */
function retryTransientSheetsError_(fn, maxAttempts) {
  maxAttempts = maxAttempts || 3;
  for (var attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return fn();
    } catch (e) {
      var message = String((e && e.message) || e);
      var isTransient = /timed out|Service Spreadsheets/i.test(message);
      if (!isTransient || attempt === maxAttempts) throw e;
      Utilities.sleep(2000 * Math.pow(2, attempt - 1));
    }
  }
}

// ---------------------------------------------------------------------
// "All Employees" report: one ZIP of every employee's own correctly-
// paginated PDF (buildEmployeeReportPdfBlob_ above -- the same throwaway-
// sheet/export/cleanup mechanics menuPrintEmployeeReport_ already uses
// successfully for one person), run as a BACKGROUND JOB spread across
// several Apps Script executions.
//
// THREE EARLIER VERSIONS of this were tried and abandoned against the real
// ~50-59 person roster, each failing a different way:
//  1. Every employee written into rows of one shared temp sheet, padding
//     each block out to a fixed row count so the next employee would land
//     on a fresh page. Wrong in practice -- the renderer's true rows-per-
//     page isn't a fixed number (varies with whether a title/summary cell
//     happened to wrap to 2 lines that month), so block boundaries drifted
//     out of alignment with the real page breaks for roughly half the
//     roster.
//  2. One real temporary SHEET per employee, every other sheet hidden,
//     then one whole-workbook export (Sheets always starts a new sheet on
//     a fresh PDF page, so no row-count guessing needed). Correct for
//     alignment, but 50+ insertSheet/hideSheet/deleteSheet calls plus
//     rendering one 50+ page combined PDF in a single UrlFetchApp.fetch
//     exceeded Apps Script's execution time limit.
//  3. A ZIP of N independently-exported single-employee PDFs, all inside
//     ONE execution (a straight loop calling buildEmployeeReportPdfBlob_
//     once per employee). Each individual export is fast on its own (it's
//     the same call "Print Employee Report (one person)" already uses
//     successfully), but 50-59 of them back to back in one execution STILL
//     exceeded the limit -- confirmed live, it died partway through with
//     one orphaned temp sheet left behind.
//
// The real constraint: there is no way to produce ~50-59 individual PDF
// exports inside Apps Script's one hard 6-minute execution ceiling, no
// matter how the work inside that one execution is organized. The fix has
// to span MULTIPLE executions -- the same ScriptApp.newTrigger time-based
// primitive this codebase already uses for recurring daily jobs
// (warmUpEmployeesCache_, Utils.gs; the daily backup, Backup.gs; daily
// deactivations, Admin.gs; daily recompute, Attendance.gs), just used here
// as a one-off continuation instead of a recurring schedule.
// ---------------------------------------------------------------------

var ALL_EMPLOYEES_REPORT_JOB_KEY = 'ALL_EMPLOYEES_REPORT_JOB';
// Conservative on purpose -- three real failures already, safer to run a
// few extra ~90-second-apart batches than to risk a 4th timeout. Raise this
// later if a real run shows plenty of headroom per batch.
var ALL_EMPLOYEES_REPORT_BATCH_SIZE = 8;

/**
 * Starts (or reports on) a background "All Employees" ZIP job -- called by
 * menuPrintAllEmployeeReports_ (Menu.gs), which already validated year/month
 * and confirmed the roster count with the admin. Returns
 * {started: true, totalCount} on a clean start, or {started: false, message}
 * if a job already looks to be in flight (the caller turns that into an
 * alert instead of silently starting a second, overlapping job).
 *
 * Doesn't do any employee processing itself -- it only writes the initial
 * job state and schedules the first batch via the exact same
 * continueAllEmployeesReportBatch_ trigger every later batch uses, so
 * there is exactly one code path that ever touches an employee's data,
 * whether it's batch 1 or batch 7.
 */
function startAllEmployeesReportJob_(year, month, precomputedLogsByEmployee) {
  var props = PropertiesService.getScriptProperties();
  var existingRaw = props.getProperty(ALL_EMPLOYEES_REPORT_JOB_KEY);
  if (existingRaw) {
    var existing = JSON.parse(existingRaw);
    // Time since the job last made PROGRESS, not time since it started --
    // a real run needing several retried batches can legitimately take
    // ~46 minutes worst case (8 batches x 4.5 min budget + ~90s gaps
    // between them), well past a 30-minute "since start" threshold while
    // still genuinely alive. lastBatchAt is stamped by
    // runAllEmployeesReportBatch_ every time it finishes a batch; the
    // `|| existing.startedAt` fallback keeps this safe for a job already
    // in flight from before this field existed. Confirmed in review: the
    // old "since start" check could treat a still-running job as dead and
    // sweep away its own pending continuation trigger below, permanently
    // stranding it with no error.
    var ageMinutes = (Date.now() - (existing.lastBatchAt || existing.startedAt)) / 60000;
    if (ageMinutes < 30) {
      return {
        started: false,
        message: 'A report is already being generated (last progress ' + Math.round(ageMinutes) + ' minute(s) ago, for ' +
          existing.month + '/' + existing.year + '). Check the "Attendance Reports" Drive folder in a few minutes, or wait for it to finish before starting another.'
      };
    }
    // Stale -- almost certainly a dead job from a past failure (a batch
    // threw, or the trigger never fired). Clean up whatever it left behind
    // and fall through to start fresh, same as a clean start below.
    cleanupAllEmployeesReportJob_(existing);
    // Also sweep any _PrintReportTemp_... tab and stray
    // continueAllEmployeesReportBatch_ trigger the dead run might have left
    // behind -- confirmed in production (2026-11-02) that Apps Script's own
    // hard 6-minute execution kill can land mid-buildEmployeeReportPdfBlob_,
    // which skips that function's own finally-block cleanup entirely (a hard
    // kill isn't a catchable exception, so finally never runs) and also
    // strands the firing trigger as Disabled, the same way an uncaught throw
    // used to before continueAllEmployeesReportBatch_'s own try/catch fix.
    // Only run here, on the already-rare "previous job looks dead" path --
    // never on every normal batch -- so this doesn't add sheet/trigger
    // scanning overhead to the happy path. Same sweep logic the manual
    // removeOrphanedPrintReportTempSheets/removeStrayAllEmployeesReportTriggers
    // utilities (HealthCheck.gs) expose for an admin who doesn't want to
    // wait out this 30-minute staleness window first.
    sweepOrphanedPrintReportTempSheets_();
    sweepStrayAllEmployeesReportTriggers_();
  }

  var logsByEmployee = precomputedLogsByEmployee !== undefined ? precomputedLogsByEmployee : getMonthLogsByEmployee_(year, month);
  var totalCount = getSortedReportEmployees_(logsByEmployee, undefined).length;
  if (totalCount === 0) {
    throw new Error('No active employees to report for ' + month + '/' + year + '.');
  }

  var scratchFolder = DriveApp.createFolder('_AllEmployeesReportScratch_' + new Date().getTime());
  var job = {
    year: year,
    month: month,
    nextIndex: 0,
    totalCount: totalCount,
    scratchFolderId: scratchFolder.getId(),
    startedAt: Date.now()
  };
  props.setProperty(ALL_EMPLOYEES_REPORT_JOB_KEY, JSON.stringify(job));

  ScriptApp.newTrigger('continueAllEmployeesReportBatch_').timeBased().after(5 * 1000).create();

  return { started: true, totalCount: totalCount };
}

/**
 * The background worker -- fired by a one-off time-based trigger, NEVER
 * called directly from a menu click. Runs with no UI attached
 * (SpreadsheetApp.getUi() would throw here), so on any failure it just
 * stops rather than trying to alert anyone: the job state is left in
 * Properties as a trail, and startAllEmployeesReportJob_'s staleness check
 * above is what eventually surfaces that to an admin, next time they try
 * to print the all-employees report.
 *
 * Processes ALL_EMPLOYEES_REPORT_BATCH_SIZE employees, saves each one's PDF
 * into the job's scratch Drive folder (NOT the real "Attendance Reports"
 * folder -- these are intermediate files, deleted again once zipped), and
 * either schedules the next batch or, if this was the last one, builds the
 * final ZIP and cleans up.
 */
function continueAllEmployeesReportBatch_() {
  var props = PropertiesService.getScriptProperties();
  var raw = props.getProperty(ALL_EMPLOYEES_REPORT_JOB_KEY);
  if (!raw) return; // job already finished/cleared -- a stray trigger fire, nothing to do
  var job = JSON.parse(raw);

  // Whole-function try/catch, deliberately swallowing anything that gets
  // past the per-employee retry/skip handling below -- discovered in
  // production (2026-10-27/28) that when a function fired by a one-off
  // ScriptApp trigger throws uncaught, Apps Script doesn't clean up that
  // trigger the way it does one that completes normally -- it leaves it
  // behind, DISABLED, still counting against the project's hard 20-trigger
  // ceiling. Every earlier failed run of this exact job left one of these
  // behind; they piled up silently (no email, by design -- see this
  // function's own doc comment above) until a later "Print Employee Report
  // - All Employees" couldn't even create its first trigger ("This script
  // has too many triggers"). A truly catastrophic, unanticipated failure
  // here now just abandons the job cleanly (same cleanup the normal
  // staleness path already does) instead of throwing -- so the trigger
  // that invoked this execution always finishes "successfully" from Apps
  // Script's point of view and is removed the normal way, never stranded.
  try {
    runAllEmployeesReportBatch_(props, job);
  } catch (e) {
    cleanupAllEmployeesReportJob_(job);
  }
}

/** The actual batch work, split out of continueAllEmployeesReportBatch_ only so that function can wrap it in one top-level try/catch -- see that function's own comment for why. */
function runAllEmployeesReportBatch_(props, job) {
  var logsByEmployee = getMonthLogsByEmployee_(job.year, job.month);
  var scheduledShiftsForMonth = getScheduledShiftsForMonth_(job.year, job.month);
  var allowancesByEmployee = getAllowancesForMonth_(job.year, job.month);
  var salaryByEmployee = getSalaryForMonth_(job.year, job.month);
  var historicalByEmployee = getHistoricalSummaryForMonth_(job.year, job.month);
  var otEligibilityByEmployee = getOtEligibilityForMonth_(job.year, job.month);
  // Re-derived fresh every batch rather than serialized into Properties --
  // deterministic given the same year/month, and much simpler than storing
  // the whole roster as JSON. Assumes attendance data isn't being actively
  // edited during the ~10-15 minute span of the whole job, which is fine
  // for an admin-triggered monthly report.
  var employees = getSortedReportEmployees_(logsByEmployee, undefined);

  var scratchFolder = DriveApp.getFolderById(job.scratchFolderId);
  var chunk = employees.slice(job.nextIndex, job.nextIndex + ALL_EMPLOYEES_REPORT_BATCH_SIZE);

  // Plain for-loop, not chunk.forEach, so it can break out early (see the
  // time-budget check below) -- forEach has no way to stop partway through.
  var batchStartedAt = Date.now();
  // Apps Script hard-kills an execution at 6 minutes with NO catchable
  // warning -- finally blocks (including buildEmployeeReportPdfBlob_'s own
  // temp-sheet cleanup) never get a chance to run when that happens, which
  // is exactly how a "_PrintReportTemp_..." tab and a stranded trigger got
  // left behind in production (2026-11-02; see sweepOrphanedPrintReportTempSheets_/
  // sweepStrayAllEmployeesReportTriggers_ above for the automatic recovery
  // side of that same incident). Rather than trying to survive a kill after
  // it's already in flight, this stops STARTING new employees once
  // comfortably under the ceiling -- leaves headroom for this batch's own
  // fixed overhead (the three getXxxForMonth_ reads above) plus whichever
  // employee is already mid-build when the check lands. Any employee not
  // yet started this batch just rolls into the next scheduled batch, via
  // the exact same "more employees remain" reschedule path below -- not a
  // separate mechanism.
  var SAFE_BATCH_BUDGET_MS = 4.5 * 60 * 1000;
  var processedCount = 0;
  for (var i = 0; i < chunk.length; i++) {
    if (Date.now() - batchStartedAt > SAFE_BATCH_BUDGET_MS) break;
    var emp = chunk[i];
    // Zero-padded index PREFIX, not just the name -- Utilities.zip has no
    // concept of entry order, so this is what lets the finalize step below
    // read the scratch folder back and reconstruct the original roster
    // order (Drive's own file listing order isn't guaranteed to match
    // creation order) just by sorting filenames.
    var index = job.nextIndex + i;
    try {
      // retryTransientSheetsError_ (above) already covers the single most
      // common failure point inside buildEmployeeReportPdfBlob_ (its own
      // cleanup call) -- this OUTER try/catch is the last line of defense
      // for anything else transient that slips through, so one employee's
      // bad luck can never again take down the whole batch (and with it,
      // every other employee's already-successful PDF sitting in this same
      // scratch folder) the way it did in production on 2026-10-27.
      var blob = retryTransientSheetsError_(function () {
        return buildEmployeeReportPdfBlob_(emp, job.year, job.month, logsByEmployee, scheduledShiftsForMonth, allowancesByEmployee, salaryByEmployee, historicalByEmployee, otEligibilityByEmployee);
      });
      blob.setName(Utilities.formatString('%03d', index) + ' - ' + emp.Name + '.pdf');
      scratchFolder.createFile(blob);
    } catch (e) {
      // Exhausted retries on a genuinely stuck case -- skip this one
      // employee rather than crash the whole job. Drops a visible .txt note
      // into the SAME scratch folder so it rides along into the final ZIP
      // below: no UI/email available from a trigger-fired function (see
      // this function's own doc comment), but an admin who opens the ZIP
      // and sees a .txt where a .pdf should be knows immediately who to
      // reprint by hand via "Print Employee Report" (one person).
      var noteBlob = Utilities.newBlob(
        'Could not generate this employee\'s report after retrying: ' + String((e && e.message) || e) +
          '\n\nReprint this one person individually via "พิมพ์รายงานพนักงาน (เลือกคน/เดือน/ปี)" in the แอดมินระบบเช็คชื่อ menu.',
        'text/plain',
        Utilities.formatString('%03d', index) + ' - FAILED - ' + emp.Name + '.txt'
      );
      scratchFolder.createFile(noteBlob);
    }
    processedCount++;
  }

  // processedCount, not chunk.length -- must reflect only what actually ran
  // if the time-budget check above broke out early, or the next batch would
  // silently skip every employee this one didn't get to.
  job.nextIndex += processedCount;
  // Stamped on every batch that actually makes it here (even a 0-progress
  // one that immediately hit the time-budget break above still proves the
  // trigger itself is alive) -- startAllEmployeesReportJob_'s staleness
  // check reads this instead of job.startedAt, so a long-but-genuinely-alive
  // run (several retried batches can add up to ~46 minutes) is never
  // mistaken for a dead one just because it's been running a while.
  job.lastBatchAt = Date.now();

  // employees.length (freshly derived just above), not the job's own
  // totalCount snapshot from when it started -- if attendance data were
  // somehow edited mid-job and the roster changed size, comparing against
  // a now-stale totalCount could either stop one batch early or, worse,
  // keep scheduling batches forever once nextIndex can never catch up to
  // a totalCount that no longer matches reality (chunk.length would stay
  // 0 every time). Comparing against the roster as it exists RIGHT NOW is
  // always a real, reachable stopping point.
  if (job.nextIndex < employees.length) {
    props.setProperty(ALL_EMPLOYEES_REPORT_JOB_KEY, JSON.stringify(job));
    ScriptApp.newTrigger('continueAllEmployeesReportBatch_').timeBased().after(90 * 1000).create();
    return;
  }

  // Last batch -- collect everything the scratch folder has, in filename
  // (== roster) order, zip it, save the real result, clean up.
  var tz = Session.getScriptTimeZone();
  var monthLabel = Utilities.formatDate(new Date(job.year, job.month - 1, 1), tz, 'yyyy-MM');
  var files = scratchFolder.getFiles();
  var blobs = [];
  while (files.hasNext()) blobs.push(files.next());
  blobs.sort(function (a, b) { return a.getName() < b.getName() ? -1 : 1; });
  var finalBlobs = blobs.map(function (f) {
    var name = f.getName();
    var blob = f.getBlob();
    if (/\.txt$/.test(name)) {
      // A FAILED note from the forEach loop above (retries exhausted for
      // that one employee) -- keep it recognizably different from a real
      // report rather than silently dropping it, just strip the sort
      // prefix so the admin sees "FAILED - Name.txt" at a glance.
      blob.setName(name.replace(/^\d{3} - /, ''));
      return blob;
    }
    // Strip the "NNN - " sort prefix and ".pdf" back off the scratch name
    // ("023 - PINGPONG.pdf" -> "PINGPONG"), then rebuild the same filename
    // shape the single-employee command already uses -- that sort prefix
    // only ever existed to survive Drive's unordered file listing, an
    // admin opening the finished ZIP has no use for it.
    var employeeName = name.replace(/^\d{3} - /, '').replace(/\.pdf$/, '');
    blob.setName('Report - ' + employeeName + ' - ' + monthLabel + '.pdf');
    return blob;
  });

  var zipBlob = Utilities.zip(finalBlobs, 'All Employee Reports - ' + monthLabel + '.zip');

  // Same folder, same sharing, same "always a new file" reasoning as
  // generateEmployeeReportPdf_ -- see its own doc comment (Menu.gs).
  var folder = getOrCreateDriveFolder_('Attendance Reports');
  folder.createFile(zipBlob).setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);

  cleanupAllEmployeesReportJob_(job);
}

/**
 * Deletes a job's scratch folder (and everything in it, via Drive's normal
 * trash -- recoverable for 30 days, not an immediate hard delete) and
 * always clears its Properties entry too -- shared by the normal
 * end-of-job path above and startAllEmployeesReportJob_'s stale-job
 * recovery, so there's exactly one place that knows how to tear a job
 * down. Safe to call even when a fresh job's state is about to be written
 * into the same Properties key right after (the stale-job recovery path
 * does exactly that) -- deleting then immediately overwriting is harmless.
 */
function cleanupAllEmployeesReportJob_(job) {
  try {
    var scratchFolder = DriveApp.getFolderById(job.scratchFolderId);
    scratchFolder.setTrashed(true);
  } catch (e) { /* already gone, or never got created -- nothing to clean up */ }
  PropertiesService.getScriptProperties().deleteProperty(ALL_EMPLOYEES_REPORT_JOB_KEY);
}

/**
 * Deletes any leftover "_PrintReportTemp_..." (or the older
 * "_PrintAllReportsTemp_...") tab -- the throwaway sheet
 * buildEmployeeReportPdfBlob_ builds while making one employee's PDF,
 * normally always deleted again in its own finally block once the export
 * finishes. The one way it survives is Apps Script's own hard 6-minute
 * execution kill landing mid-build -- a platform kill, not a catchable
 * exception, so that finally block never gets a chance to run. Single
 * source of truth for what counts as one of these tabs, shared by the
 * manual removeOrphanedPrintReportTempSheets (HealthCheck.gs, for an admin
 * who wants to sweep immediately) and startAllEmployeesReportJob_'s
 * stale-job recovery (which runs this automatically next time the job is
 * started, so a hard-kill death self-heals without needing an admin to
 * notice and run the manual utility). Returns the count removed.
 */
function sweepOrphanedPrintReportTempSheets_() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var removed = 0;
  ss.getSheets().forEach(function (s) {
    var name = s.getName();
    if (name.indexOf('_PrintReportTemp_') === 0 || name.indexOf('_PrintAllReportsTemp_') === 0) {
      try {
        ss.deleteSheet(s);
        removed++;
      } catch (e) {
        // Logged, not swallowed silently -- a real failure here (not just
        // "someone already deleted it") would otherwise have no visibility
        // at all, including for the admin-facing manual utility
        // (removeOrphanedPrintReportTempSheets, HealthCheck.gs) that calls
        // this expecting Logger.log output to actually mean something
        // (code review catch, 2026-11-03).
        Logger.log('sweepOrphanedPrintReportTempSheets_: could not delete "' + name + '": ' + e.message);
      }
    }
  });
  return removed;
}

/**
 * Deletes every leftover continueAllEmployeesReportBatch_ trigger --
 * stranded Disabled the same way an uncaught throw used to before
 * continueAllEmployeesReportBatch_'s own try/catch fix, except this path
 * (Apps Script's hard execution-kill) still isn't catchable, so a trigger
 * can still get stranded this way. Single source of truth for this sweep,
 * shared by the manual removeStrayAllEmployeesReportTriggers (HealthCheck.gs)
 * and startAllEmployeesReportJob_'s stale-job recovery, same reasoning as
 * sweepOrphanedPrintReportTempSheets_ just above. ScriptApp.getProjectTriggers()
 * only ever returns triggers owned by whoever runs this -- Apps Script has
 * no API for deleting another user's triggers. Returns the count removed.
 */
function sweepStrayAllEmployeesReportTriggers_() {
  var removed = 0;
  ScriptApp.getProjectTriggers().forEach(function (trigger) {
    if (trigger.getHandlerFunction() === 'continueAllEmployeesReportBatch_') {
      try {
        ScriptApp.deleteTrigger(trigger);
        removed++;
      } catch (e) {
        // Caught per-trigger, not left to propagate -- this now runs
        // automatically from startAllEmployeesReportJob_'s stale-job
        // recovery (not just the manual HealthCheck.gs utility anymore), so
        // one trigger failing to delete must not abort starting the fresh
        // job that recovery path falls through to right after this call
        // (code review catch, 2026-11-03).
        Logger.log('sweepStrayAllEmployeesReportTriggers_: could not delete a stray trigger: ' + e.message);
      }
    }
  });
  return removed;
}

/**
 * Permanent "Report" sheet: pick Year (B1) / Month (B2) from the dropdowns
 * and the table below refreshes immediately, pulled fresh from AttendanceLog
 * -- no need to go through the app. Separate from the one-off "Report
 * YYYY-MM" tabs the app's "Generate Report" button still makes; both can
 * coexist.
 */
var LIVE_REPORT_SHEET_NAME = 'Report';
var LIVE_REPORT_DATA_START_ROW = 4;

/**
 * One-off: creates (or re-links) the permanent "Report" sheet and its
 * Year/Month dropdowns. Run once from the editor: select setupLiveReportSheet
 * in the toolbar dropdown, click Run.
 */
function setupLiveReportSheet() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = ss.getSheetByName(LIVE_REPORT_SHEET_NAME);
  if (!sheet) sheet = ss.insertSheet(LIVE_REPORT_SHEET_NAME);

  sheet.getRange('A1').setValue('Year:');
  sheet.getRange('A2').setValue('Month:');
  sheet.getRange('A1:A2').setBackground('#ffff00');
  sheet.getRange('B1:B2').setBackground('#ff6d01');

  var thisYear = new Date().getFullYear();
  var years = [];
  for (var y = thisYear - 1; y <= thisYear + 3; y++) years.push(y);
  var yearRule = SpreadsheetApp.newDataValidation().requireValueInList(years, true).build();
  var yearCell = sheet.getRange('B1');
  yearCell.setDataValidation(yearRule);
  if (!yearCell.getValue()) yearCell.setValue(thisYear);

  var months = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 'All']; // "All" lists the whole fiscal year (Apr Year - Mar Year+1) as 12 concatenated month blocks -- see writeYearlyReportData_
  var monthRule = SpreadsheetApp.newDataValidation().requireValueInList(months, true).build();
  var monthCell = sheet.getRange('B2');
  monthCell.setDataValidation(monthRule);
  if (!monthCell.getValue()) monthCell.setValue(new Date().getMonth() + 1);

  sheet.setFrozenRows(LIVE_REPORT_DATA_START_ROW - 1);

  refreshLiveReportSheet_();
  Logger.log('Live Report sheet ready. Change the Year or Month dropdown at the top to refresh it.');
}

/**
 * One-off: strips any leftover Format > Alternating colors banding from the
 * live Report sheet (e.g. from manual formatting before the sheet was
 * automated). Our own coloring -- weekend tint, Late highlight, employee
 * header rows -- is all applied directly via setBackgrounds, not banding, so
 * this is safe to run anytime and never touches cell values. Run once from
 * the editor: select removeReportBandings in the toolbar dropdown, click Run.
 */
function removeReportBandings() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = ss.getSheetByName(LIVE_REPORT_SHEET_NAME);
  if (!sheet) {
    Logger.log('No "Report" sheet found.');
    return;
  }

  var bandings = sheet.getBandings();
  bandings.forEach(function (b) { b.remove(); });
  Logger.log('Removed ' + bandings.length + ' banding range(s) from the Report sheet.');
}

/** Rereads the Year/Month dropdowns and rewrites the data area below them. */
function refreshLiveReportSheet_() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = ss.getSheetByName(LIVE_REPORT_SHEET_NAME);
  if (!sheet) return;

  var year = Number(sheet.getRange('B1').getValue());
  var monthRaw = sheet.getRange('B2').getValue();
  var isAllMonths = String(monthRaw).trim().toLowerCase() === 'all';
  var month = isAllMonths ? null : Number(monthRaw);
  if (!year || (!isAllMonths && (!month || month < 1 || month > 12))) return;

  var maxRows = sheet.getMaxRows();
  if (maxRows >= LIVE_REPORT_DATA_START_ROW) {
    var clearRange = sheet.getRange(LIVE_REPORT_DATA_START_ROW, 1, maxRows - LIVE_REPORT_DATA_START_ROW + 1, sheet.getMaxColumns());
    clearRange.breakApart(); // undoes the "All" view's month-divider merges, if any -- clearContent/setBackground below don't touch merges
    clearRange.clearContent();
    clearRange.setBackground(null);
    clearRange.setFontColor(null);
    clearRange.setFontWeight(null);
    clearRange.setBorder(false, false, false, false, false, false);
    // Wrap strategy was never cleared here -- every call above resets
    // content/background/font/border, but a cell's wrap strategy is sticky
    // across refreshes. Harmless for most columns, but the Day column (e.g.
    // "Wednesday", the longest weekday name) sits right at the column's
    // natural width: if a cell there was ever left on WRAP (a stray manual
    // edit, or old data from before this reset existed), that one cell
    // alone renders taller/wrapped on every future refresh even though
    // writeMonthlyReportData_ never asks for wrapping on data rows (only the
    // Name/Department merge does -- see its own setWrap(true) call) and
    // every other same-column cell displays fine (confirmed live, 2026-12-03:
    // one single "Wednesday" cell wrapped while every other Wednesday that
    // month didn't). OVERFLOW matches the un-set default every other data
    // cell already renders with.
    clearRange.setWrapStrategy(SpreadsheetApp.WrapStrategy.OVERFLOW);
  }

  if (isAllMonths) {
    writeYearlyReportData_(sheet, LIVE_REPORT_DATA_START_ROW, year);
  } else {
    writeMonthlyReportData_(sheet, LIVE_REPORT_DATA_START_ROW, year, month);
  }
}

/**
 * "All" Month option for the live Report sheet -- writeMonthlyReportData_'s
 * full daily breakdown, run once per month of the fiscal year (April `year`
 * through March `year + 1`, matching aggregateYearSummary_/the Summary
 * sheet's "All") and concatenated top to bottom, each month preceded by a
 * dark divider row so 12 months' worth of employee blocks stays readable.
 *
 * Reads AttendanceLog once (like aggregateYearSummary_ does for Summary)
 * and slices out each fiscal month's data with aggregateMonthLogs_, instead
 * of letting writeMonthlyReportData_ call getMonthLogsByEmployee_ fresh 12
 * times -- that would mean the whole AttendanceLog sheet gets read 12 times
 * over for one "All" refresh.
 */
function writeYearlyReportData_(sheet, startRow, year) {
  var tz = Session.getScriptTimeZone();
  var COLS = 10; // same column count as writeMonthlyReportData_'s table
  var row = startRow;

  var attendanceLogValues = getSheet_('AttendanceLog').getDataRange().getValues();

  for (var i = 0; i < 12; i++) {
    var monthIndex0 = (FISCAL_YEAR_START_MONTH + i) % 12; // 0-11
    var calendarYear = year + Math.floor((FISCAL_YEAR_START_MONTH + i) / 12);

    sheet.getRange(row, 1).setValue(Utilities.formatDate(new Date(calendarYear, monthIndex0, 1), tz, 'MMMM yyyy'));
    sheet.getRange(row, 1, 1, COLS).merge().setBackground('#434343').setFontColor('#ffffff').setFontWeight('bold').setHorizontalAlignment('center');
    row++;

    var logsByEmployee = aggregateMonthLogs_(attendanceLogValues, calendarYear, monthIndex0 + 1);
    row += writeMonthlyReportData_(sheet, row, calendarYear, monthIndex0 + 1, logsByEmployee);
  }
}

/**
 * Simple trigger: fires on every manual edit anywhere in the spreadsheet.
 * Only reacts when the edit is the Year or Month dropdown on the live
 * "Report" or "Summary" sheet -- everything else is ignored.
 */
function onEdit(e) {
  var sheet = e.range.getSheet();
  if (e.range.getColumn() !== 2 || e.range.getRow() > 2) return; // only B1 (Year) or B2 (Month)

  if (sheet.getName() === LIVE_REPORT_SHEET_NAME) {
    refreshLiveReportSheet_();
  } else if (sheet.getName() === LIVE_SUMMARY_SHEET_NAME) {
    refreshLiveSummarySheet_();
  }
}

/**
 * Permanent "Summary" sheet: one condensed row per employee (days worked,
 * late count, OT total) instead of Report's full daily breakdown. Same
 * Year/Month dropdown + auto-refresh pattern as the live "Report" sheet,
 * pulled fresh from AttendanceLog every time the dropdown changes.
 */
var LIVE_SUMMARY_SHEET_NAME = 'Summary';
var LIVE_SUMMARY_DATA_START_ROW = 4;

// OT pay rates for the Summary sheet's "OT Pay (Baht)" column.
var JP_OT_BAHT_PER_MIN = 8.33; // Japanese: flat baht per OT minute, salary-independent.
// Thai: baht per OT quarter (15 min) = Salary / 640, i.e.
//   Salary /30 days /8 work-hours /4 quarters-per-hour, then x1.5 OT multiplier
//   = Salary / (30*8*4) * 1.5 = Salary / 640.
// So a Thai employee needs a salary on file for the month being priced to earn
// OT pay that month; "Salary" here means that month's own "Salary YYYY-MM"
// sheet entry (getSalaryForMonth_, Attendance.gs), NOT the Employees sheet's
// Salary column -- a raise must never retroactively change a past month's OT
// Pay. No entry for that employee that month leaves their OT Pay blank (not
// eligible), same as a blank Salary always has.
var THAI_OT_QUARTER_DIVISOR = 640;

/**
 * One-off: creates (or re-links) the permanent "Summary" sheet and its
 * Year/Month dropdowns. Run once from the editor: select setupLiveSummarySheet
 * in the toolbar dropdown, click Run.
 */
function setupLiveSummarySheet() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = ss.getSheetByName(LIVE_SUMMARY_SHEET_NAME);
  if (!sheet) sheet = ss.insertSheet(LIVE_SUMMARY_SHEET_NAME);

  sheet.getRange('A1').setValue('Year:');
  sheet.getRange('A2').setValue('Month:');
  sheet.getRange('A1:A2').setBackground('#ffff00');

  var thisYear = new Date().getFullYear();
  var years = [];
  for (var y = thisYear - 1; y <= thisYear + 3; y++) years.push(y);
  var yearRule = SpreadsheetApp.newDataValidation().requireValueInList(years, true).build();
  var yearCell = sheet.getRange('B1');
  yearCell.setDataValidation(yearRule);
  if (!yearCell.getValue()) yearCell.setValue(thisYear);

  var months = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 'All']; // "All" sums the whole Year (B1) instead of one month -- see writeYearlySummaryData_
  var monthRule = SpreadsheetApp.newDataValidation().requireValueInList(months, true).build();
  var monthCell = sheet.getRange('B2');
  monthCell.setDataValidation(monthRule);
  if (!monthCell.getValue()) monthCell.setValue(new Date().getMonth() + 1);

  sheet.setFrozenRows(LIVE_SUMMARY_DATA_START_ROW - 1);

  refreshLiveSummarySheet_();
  Logger.log('Live Summary sheet ready. Change the Year or Month dropdown at the top to refresh it.');
}

/** Rereads the Year/Month dropdowns and rewrites the totals table below them. */
function refreshLiveSummarySheet_() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = ss.getSheetByName(LIVE_SUMMARY_SHEET_NAME);
  if (!sheet) return;

  ensureColumns_('Employees', ['Salary']); // adds the header if missing so Thai OT Pay can work without a manual setup step

  var year = Number(sheet.getRange('B1').getValue());
  var monthRaw = sheet.getRange('B2').getValue();
  var isAllMonths = String(monthRaw).trim().toLowerCase() === 'all';
  var month = isAllMonths ? null : Number(monthRaw);
  if (!year || (!isAllMonths && (!month || month < 1 || month > 12))) return;

  var maxRows = sheet.getMaxRows();
  if (maxRows >= LIVE_SUMMARY_DATA_START_ROW) {
    var clearRange = sheet.getRange(LIVE_SUMMARY_DATA_START_ROW, 1, maxRows - LIVE_SUMMARY_DATA_START_ROW + 1, sheet.getMaxColumns());
    clearRange.clearContent();
    clearRange.setBackground(null);
    clearRange.setFontColor(null);
    clearRange.setFontWeight(null);
  }

  if (isAllMonths) {
    writeYearlySummaryData_(sheet, LIVE_SUMMARY_DATA_START_ROW, year);
  } else {
    writeMonthlySummaryData_(sheet, LIVE_SUMMARY_DATA_START_ROW, year, month);
  }
}

/**
 * Leave-type columns for the Summary sheet: how many days of each type an
 * employee took. Read from the Schedule sheet's shift cells, not
 * AttendanceLog -- someone on leave never taps the kiosk, so there's no log
 * row to count there, only the scheduled shift text. A Half Day Leave cell
 * counts as 0.5 toward its full-day counterpart. Column order is what was
 * asked for, not alphabetical.
 *
 * Keys cover both the current AM/PM-variant labels (see SHIFTS' own
 * comment, Attendance.gs) and the legacy plain "Half Day X Leave" labels
 * (no embedded time) that older "Schedule YYYY-MM" sheets from before
 * 2026-10-02 may still have written in -- dropping the legacy keys would
 * silently stop counting historical half-day leave that's already on the
 * books. Deliberately NOT keyed by a generic "Half Day " prefix match --
 * this needs to know WHICH full leave type each variant counts toward, not
 * just "is this a Half Day cell at all".
 */
var LEAVE_COUNT_TYPES = ['Annual Leave', 'Sick Leave', 'Paid Special Leave', 'Substitutional Leave', 'Unpaid Leave', 'Maternity Leave'];
var HALF_DAY_LEAVE_COUNTS_AS_ = {
  'Half Day Annual Leave': 'Annual Leave', // legacy, pre-2026-10-02
  'Half Day Annual Leave AM 8:00-12:30': 'Annual Leave',
  'Half Day Annual Leave PM 12:30-17:00': 'Annual Leave',
  'Half Day Sick Leave': 'Sick Leave', // legacy, pre-2026-10-02
  'Half Day Sick Leave AM 8:00-12:30': 'Sick Leave',
  'Half Day Sick Leave PM 12:30-17:00': 'Sick Leave',
  'Half Day Unpaid Leave': 'Unpaid Leave', // legacy, pre-2026-10-02
  'Half Day Unpaid Leave AM 8:00-12:30': 'Unpaid Leave',
  'Half Day Unpaid Leave PM 12:30-17:00': 'Unpaid Leave'
};

// Employees-sheet rows that exist purely for Dashboard/Admin-screen login
// (see requireAdmin_ in Auth.gs) and never represent a real clocking-in
// employee -- excluded from every Dashboard-facing employee list so they
// never show up as a person with zero activity. Matched by Name, not
// EmployeeID/Active/IsAdmin, so the account's own login keeps working
// completely unchanged; this only trims it from these two rendered lists.
// Lowercased here (not just at compare time) so isDashboardExcludedEmployee_
// below only needs to normalize one side. Accepted tradeoff: matching by
// Name (there's no "this row is an admin identity" field to key off
// instead) means a real employee ever literally named "Admin" would also be
// excluded -- treated as implausible enough not to design around.
var DASHBOARD_EXCLUDED_EMPLOYEE_NAMES = ['admin'];

// Case/whitespace-insensitive on purpose, same convention as
// findEmployeeByNameOrId_ (Utils.gs) -- a sheet edit that leaves a trailing
// space or different casing on this row's Name must not silently defeat the
// exclusion. Defined once and reused by both Dashboard-facing filters below
// so a future tweak to the matching rule can't end up applied to only one of
// them and reintroduce a Daily-vs-Monthly mismatch, the same failure mode
// the isEventShift_ parity comment a few hundred lines below already guards
// against for a different field.
function isDashboardExcludedEmployee_(emp) {
  var name = String(emp.Name || '').toLowerCase().trim();
  return DASHBOARD_EXCLUDED_EMPLOYEE_NAMES.indexOf(name) !== -1;
}

/** One employee's leave-type counts from a getScheduledShiftsForMonth_ result -- { [LEAVE_COUNT_TYPES[i]]: count }, see HALF_DAY_LEAVE_COUNTS_AS_ above. */
function countLeavesForEmployee_(scheduledShiftsForMonth, employeeId) {
  var counts = {};
  LEAVE_COUNT_TYPES.forEach(function (t) { counts[t] = 0; });
  var byDay = scheduledShiftsForMonth[employeeId];
  if (!byDay) return counts;
  for (var day in byDay) {
    var shift = byDay[day];
    if (counts.hasOwnProperty(shift)) {
      counts[shift] += 1;
    } else if (HALF_DAY_LEAVE_COUNTS_AS_[shift]) {
      counts[HALF_DAY_LEAVE_COUNTS_AS_[shift]] += 0.5;
    }
  }
  return counts;
}

/**
 * Which specific days were Unpaid Leave this month, for a caller that
 * already has ONE employee's own { day: shift } object (not the whole-
 * roster { employeeId: { day: shift } } shape leaveDetailForEmployee_
 * below expects) -- wraps leaveDetailForEmployee_ in a single-key object
 * (not countLeavesForEmployee_ above, which has the same whole-roster
 * shape but only keeps a running count, not which day each cell fell
 * on). Filters its full LEAVE_COUNT_TYPES result
 * down to just 'Unpaid Leave' and drops the now-redundant `type` field --
 * added 2026-11-14 for the Kiosk My Schedule's Days Worked & Unpaid Leave
 * tap-to-expand box/popup (kioskUnpaidLeaveFields_, Attendance.gs), which
 * derives BOTH the day count shown on the box and the day list shown in
 * the popup from this one array (1 per full-day entry, 0.5 per half-day
 * entry) -- a short-lived sibling, countUnpaidLeaveDaysForEmployee_,
 * independently re-scanned the same data via countLeavesForEmployee_ to
 * get just the count; removed 2026-11-16 once review pointed out that
 * two separately-written scans of the same HALF_DAY_LEAVE_COUNTS_AS_
 * branching could silently drift apart from each other over time, same
 * risk this function's own original comment already warned about for a
 * hand-rolled second scan. Returns [{ day, half }], sorted by day
 * ascending (leaveDetailForEmployee_ already sorts; filtering
 * afterward preserves that order).
 */
function unpaidLeaveDetailForEmployee_(scheduledShiftsForEmployee) {
  return leaveDetailForEmployee_({ employee: scheduledShiftsForEmployee || {} }, 'employee')
    .filter(function (d) { return d.type === 'Unpaid Leave'; })
    .map(function (d) { return { day: d.day, half: d.half }; });
}

/**
 * Same scan as countLeavesForEmployee_, but keeps WHICH day each leave cell
 * fell on instead of just the running count -- backs the Dashboard Monthly
 * view's Leave pill popup (click a nonzero Leave badge to see which dates),
 * requested right after the Allowance pill got the same click-to-open-modal
 * treatment (2026-11-03). Returns [{ day, type (one of LEAVE_COUNT_TYPES),
 * half (true for a Half Day cell, same HALF_DAY_LEAVE_COUNTS_AS_ mapping) }],
 * sorted by day ascending.
 */
function leaveDetailForEmployee_(scheduledShiftsForMonth, employeeId) {
  var detail = [];
  var byDay = scheduledShiftsForMonth[employeeId];
  if (!byDay) return detail;
  for (var day in byDay) {
    var shift = byDay[day];
    if (LEAVE_COUNT_TYPES.indexOf(shift) !== -1) {
      detail.push({ day: Number(day), type: shift, half: false });
    } else if (HALF_DAY_LEAVE_COUNTS_AS_[shift]) {
      detail.push({ day: Number(day), type: HALF_DAY_LEAVE_COUNTS_AS_[shift], half: true });
    }
  }
  detail.sort(function (a, b) { return a.day - b.day; });
  return detail;
}

/**
 * Whole-fiscal-year version of countLeavesForEmployee_ + leaveDetailForEmployee_
 * combined into one pass, for the Summary sheet's "All" AND the Dashboard
 * Monthly view's "All (fiscal year)" Leave popup -- sums/collects across all
 * 12 of the fiscal year's "Schedule YYYY-MM" sheets. Unlike aggregateYearSummary_
 * (one AttendanceLog to read in a single pass) there's no way around reading
 * each month's Schedule sheet separately -- they're 12 different sheets.
 * Combined into one function (rather than a separate detail-only pass
 * alongside countLeavesForYear_) so the Dashboard's "All" view, which needs
 * both, doesn't read all 12 Schedule sheets twice over.
 *
 * monthsWithRealData: aggregateYearSummary_'s per-employee-per-month
 * presence map (see its own doc comment), passed in by the caller (which
 * already computed it via aggregateYearSummary_ for the Days/OT merge) --
 * reused here as the SAME "has real data this month" signal for the
 * Historical Summary leave fallback below, rather than this function
 * deriving its own from Schedule presence alone. The two merges disagreeing
 * (e.g. an employee with real AttendanceLog punches this month but no
 * Schedule row yet) used to let one Summary row show real Days Worked/OT
 * next to Historical-sourced Leave counts for the very same month --
 * sharing one signal makes that impossible.
 */
function leaveCountsAndDetailForYear_(year, monthsWithRealData) {
  var countsByEmployee = {}; // { [employeeId]: { [LEAVE_COUNT_TYPES[i]]: count } }
  var detailByEmployee = {}; // { [employeeId]: [{ day, type, half, month, year }] }
  // Per-fiscal-month Unpaid Leave day count, { [employeeId]: { '<calYear>-<calMonth>': days } }
  // -- getEffectiveYearTotals_ (HistoricalSummary.gs) needs this to price
  // each fiscal month's Unpaid Leave deduction against THAT month's own
  // Salary sheet (a mid-year raise must split correctly, same reasoning
  // otByMonth already exists for OT pay) rather than one flat year-total
  // count against a single salary figure.
  var unpaidByMonth = {};
  // Every employee, not just Object.keys(scheduledShiftsForMonth) below --
  // needed so a fiscal month with no real Schedule tab at all can still
  // check each employee's Historical Summary row (HistoricalSummary.gs) for
  // that month, same "real data wins, Historical Summary fills the rest"
  // rule every other merge in this feature follows.
  var allEmployees = getAllEmployees_();
  for (var i = 0; i < 12; i++) {
    var monthIndex0 = (FISCAL_YEAR_START_MONTH + i) % 12;
    var calendarYear = year + Math.floor((FISCAL_YEAR_START_MONTH + i) / 12);
    var calMonth = monthIndex0 + 1;
    var monthKey = calendarYear + '-' + calMonth;
    var scheduledShiftsForMonth = getScheduledShiftsForMonth_(calendarYear, calMonth);
    var historicalForMonth = getHistoricalSummaryForMonth_(calendarYear, calMonth);
    for (var employeeId in scheduledShiftsForMonth) {
      var monthCounts = countLeavesForEmployee_(scheduledShiftsForMonth, employeeId);
      if (!countsByEmployee[employeeId]) {
        countsByEmployee[employeeId] = {};
        LEAVE_COUNT_TYPES.forEach(function (t) { countsByEmployee[employeeId][t] = 0; });
      }
      LEAVE_COUNT_TYPES.forEach(function (t) { countsByEmployee[employeeId][t] += monthCounts[t]; });
      if (!unpaidByMonth[employeeId]) unpaidByMonth[employeeId] = {};
      unpaidByMonth[employeeId][monthKey] = monthCounts['Unpaid Leave'];

      var monthDetail = leaveDetailForEmployee_(scheduledShiftsForMonth, employeeId);
      if (monthDetail.length) {
        if (!detailByEmployee[employeeId]) detailByEmployee[employeeId] = [];
        monthDetail.forEach(function (d) {
          detailByEmployee[employeeId].push({ day: d.day, type: d.type, half: d.half, month: calMonth, year: calendarYear });
        });
      }
    }

    // Historical Summary fallback, only for employees with NO real data
    // this fiscal month at all (monthsWithRealData -- see this function's
    // own doc comment for why that's the right test here, not just
    // Schedule presence) -- no detail entries added (Historical Summary
    // has no day-level data), so a backfilled month contributes to the
    // Dashboard Leave popup's total count but not its per-day list.
    allEmployees.forEach(function (emp) {
      if (monthsWithRealData[emp.EmployeeID + '|' + monthKey]) return; // real data already counted above
      var historical = historicalForMonth[emp.EmployeeID];
      if (!historical) return;
      if (!countsByEmployee[emp.EmployeeID]) {
        countsByEmployee[emp.EmployeeID] = {};
        LEAVE_COUNT_TYPES.forEach(function (t) { countsByEmployee[emp.EmployeeID][t] = 0; });
      }
      LEAVE_COUNT_TYPES.forEach(function (t) { countsByEmployee[emp.EmployeeID][t] += historical.leaveCounts[t] || 0; });
      if (!unpaidByMonth[emp.EmployeeID]) unpaidByMonth[emp.EmployeeID] = {};
      unpaidByMonth[emp.EmployeeID][monthKey] = historical.leaveCounts['Unpaid Leave'] || 0;
    });
  }
  return { counts: countsByEmployee, detail: detailByEmployee, unpaidByMonth: unpaidByMonth };
}

/** Thin wrapper kept for the Summary sheet's existing call site (writeYearlySummaryData_), which only ever needed the counts half of leaveCountsAndDetailForYear_. */
function countLeavesForYear_(year, monthsWithRealData) {
  return leaveCountsAndDetailForYear_(year, monthsWithRealData).counts;
}

/**
 * autoResizeColumns fits each column to its content, but the fit can come
 * out a few pixels too tight for bold header text (e.g. "Paid Special
 * Leave") -- letters get clipped at the edge instead of wrapping. Widening
 * every column a bit afterward is the standard workaround.
 */
function autoResizeColumnsWithPadding_(sheet, numCols) {
  sheet.autoResizeColumns(1, numCols);
  for (var c = 1; c <= numCols; c++) {
    sheet.setColumnWidth(c, sheet.getColumnWidth(c) + 16);
  }
}

/**
 * Totals one employee's days worked/late/OT for a month from their real
 * AttendanceLog day-entries, PLUS any day scheduled as an "Event ..." shift
 * that has no entry at all -- those still count as a full day worked, never
 * late, no OT, same as a real Event punch (eventShiftOverrideTimestamp_
 * already forces that outcome when someone does tap in/out on one). Without
 * this, an Event day nobody happened to clock would just look unworked in
 * every report, even though the whole point of an Event shift is that
 * nobody's expected to clock it the normal way. `scheduledShiftsForEmployee`
 * is scheduledShiftsForMonth[employeeId] (may be undefined).
 */
function sumMonthTotals_(dayLogs, scheduledShiftsForEmployee, daysInMonth) {
  var daysWorked = 0, lateCount = 0, overCount = 0, otMinutesTotal = 0, otQuartersTotal = 0;
  // Mirrors lateCount/overCount exactly, one entry per day that incremented
  // the count -- lets the Dashboard's Monthly popup show an admin WHICH
  // dates a "4" actually refers to instead of just the bare number. Pushed
  // at the same two sites as the counts themselves so the two can never
  // drift apart.
  var lateDays = [], overDays = [];
  for (var day = 1; day <= daysInMonth; day++) {
    var entry = dayLogs[day];
    var scheduledShift = scheduledShiftsForEmployee && scheduledShiftsForEmployee[day];
    // Checked before the Event-day branch below and regardless of it: break
    // punches are independent, real taps that happen no matter what the day
    // was scheduled as, so an over-budget break on an Event day must still
    // count -- unlike Late/OT, which the Event-day branch's `continue`
    // deliberately overrides because those are about official clock times.
    if (entry && entry.breakMinutes > DAILY_BREAK_BUDGET_MINUTES) {
      overCount++;
      // entry.breakMinutes here is the real, undiscounted figure (see this
      // function's own doc comment reference in CLAUDE.md) -- deliberately
      // NOT run through discountedBreakMinutes_ the way the Daily view's
      // live red flag is, so the popup's per-day minutes agree with this
      // same overCount and with the Report tab's own Break (min) column,
      // not with the Daily view's discounted total.
      overDays.push({ day: day, breakMinutes: entry.breakMinutes });
    }
    // Checked next: an Event day always counts as a full day worked, never
    // late, no OT, no matter what (or how little) of it got actually logged
    // -- including the edge case of a stray OUT-only row with no matching IN
    // (e.g. a backdated OUT, or a forgotten clock-in that day), which would
    // otherwise silently fail the `entry.timeIn` check below and drop the
    // day from Days Worked despite being an Event day. A real Event punch
    // already has entry.timeIn forced to the shift's own start time (see
    // eventShiftOverrideTimestamp_) and would count either way, so this
    // never double-counts against the entry-based path below -- the two are
    // mutually exclusive per day (continue).
    //
    // Deliberately isEventShift_ here, NOT isNoLateNoOtShift_. A normal
    // Special day always has a real punch backing it (it's the employee's
    // own pick at check-in, and an overnight one writes the SAME "Special
    // ..." string onto both its start and end day's Schedule cell -- see
    // recordAttendance_), so widening this to Special would double-count an
    // overnight Special shift as two separate "days worked" (the start day
    // via its real IN, the end day via this synthesis, since the end day's
    // only real row is an OUT, which this IN-based synthesis doesn't see).
    // The Late/OT skip below, however, DOES need to cover Special too -- see
    // the isNoLateNoOtShift_ call.
    // Full Day and Half Day Event both credit exactly one full day worked
    // here, with no 0.5 discount the way HALF_DAY_LEAVE_COUNTS_AS_ gives a
    // Half Day Leave elsewhere in this function -- confirmed intentional
    // (2026-10-20): the two Event labels exist purely so the Schedule
    // sheet records which kind of event day it was, explicitly NOT to
    // change any computed number, Days Worked included -- see SHIFTS' own
    // comment block in Attendance.gs.
    if (isEventShift_(scheduledShift)) {
      daysWorked++;
      continue;
    }
    if (entry) {
      // A day the Schedule sheet marks as a full-day Leave type (Annual/Sick/
      // Unpaid/Paid Special/Substitutional/Maternity Leave, or Holiday) never
      // counts as a Day Worked here even with a real punch -- e.g. someone who
      // tapped IN briefly then went home sick and had the whole day marked
      // Sick Leave used to count as BOTH a Day Worked AND a Sick Leave day,
      // with no reconciliation (countLeavesForEmployee_ tallies Sick Leave
      // purely from this same Schedule cell, totally independent of this
      // function). Leave wins over the punch for Days Worked purposes only --
      // deliberately NOT extended to Late/OT below (isNoLateNoOtShift_ stays
      // Event/Special-only), so a late or OT-eligible punch on a Leave day
      // still counts toward Late/OT exactly as before; confirmed with the user
      // this is intentional, not an oversight (2026-10-30).
      if (entry.timeIn && FULL_DAY_OFF_SHIFTS.indexOf(scheduledShift) === -1) daysWorked++;
      // Every other Late/OT view (Report tab, Dashboard Daily, Recompute,
      // the Summary sheet's own yearly "All" rollup) exempts both Event AND
      // Special days via isNoLateNoOtShift_ -- this monthly Summary used to
      // only check isEventShift_ here, so a Special day (whose Late/OT
      // columns are already correctly false/0 at check-in time -- see
      // isSpecialShift_'s own comment, Attendance.gs -- but could still be
      // wrong on a row recorded before the employee's shift was later
      // changed to Special, same retroactive-edit scenario as Event) wasn't
      // covered here, disagreeing with every other view for the same
      // employee/day.
      var isNoLateOtDay = isNoLateNoOtShift_(scheduledShift);
      if (entry.late && !isNoLateOtDay) {
        lateCount++;
        // entry.shift is the shift actually resolved/recorded on this IN row
        // at check-in time (resolveSpecialOrPickedShift_, Attendance.gs) --
        // the same value isLate_ was originally compared against to set
        // entry.late in the first place -- NOT scheduledShift (the Schedule
        // sheet's current cell, which can have been edited since and would
        // then silently disagree with why this day was actually marked
        // late). getShiftStartTime_ (Attendance.gs) is the same "first H:MM
        // in the string" extraction every other shift-start lookup in this
        // codebase already uses.
        var lateShiftStart = getShiftStartTime_(entry.shift || '');
        var lateMinutes = null, shiftStartLabel = null;
        if (lateShiftStart && entry.timeIn) {
          var shiftStartTs = new Date(entry.timeIn.getFullYear(), entry.timeIn.getMonth(), entry.timeIn.getDate(), lateShiftStart.hour, lateShiftStart.minute, 0);
          lateMinutes = Math.round((entry.timeIn.getTime() - shiftStartTs.getTime()) / 60000);
          shiftStartLabel = Utilities.formatDate(shiftStartTs, Session.getScriptTimeZone(), 'HH:mm');
        }
        lateDays.push({
          day: day,
          timeIn: entry.timeIn ? Utilities.formatDate(entry.timeIn, Session.getScriptTimeZone(), 'HH:mm') : null,
          shiftStart: shiftStartLabel,
          lateMinutes: lateMinutes
        });
      }
      if (!isNoLateOtDay) {
        otMinutesTotal += entry.otMinutes || 0;
        otQuartersTotal += entry.otQuarters || 0;
      }
    }
  }
  return {
    daysWorked: daysWorked, lateCount: lateCount, overCount: overCount,
    otMinutesTotal: otMinutesTotal, otQuartersTotal: otQuartersTotal,
    lateDays: lateDays, overDays: overDays
  };
}

/**
 * Writes one condensed totals row per employee (days worked, late count, OT
 * totals, leave-type counts) into `sheet` starting at `startRow`. Same sort
 * order as the Report sheet (Japanese first, then Thai staff with any OT
 * this month, then the rest, Employee ID order within each group).
 */
function writeMonthlySummaryData_(sheet, startRow, year, month) {
  var logsByEmployee = getMonthLogsByEmployee_(year, month);
  var scheduledShiftsForMonth = getScheduledShiftsForMonth_(year, month);
  var daysInMonth = new Date(year, month, 0).getDate();
  // One read of the whole Allowances sheet for every employee's total this
  // month, not one read per employee (see getAllowancesForMonth_'s doc
  // comment, Allowances.gs).
  var allowancesByEmployee = getAllowancesForMonth_(year, month);
  // Same "read once, not per employee" reasoning -- this month's Salary
  // sheet (getSalaryForMonth_, Attendance.gs), used below by computeOtPay_
  // instead of each employee's (possibly stale, possibly since-changed)
  // Employees.Salary value.
  var salaryByEmployee = getSalaryForMonth_(year, month);
  // One read of the whole Historical Summary sheet for this month, not one
  // per employee -- getEffectiveMonthTotals_ (HistoricalSummary.gs) uses
  // this to fall back to a backfilled record for an employee with no real
  // data this month.
  var historicalByEmployee = getHistoricalSummaryForMonth_(year, month);
  // One read of the whole Salary sheet's "OT Eligible" column for this
  // month -- see getEffectiveMonthTotals_'s own doc comment for how a
  // FALSE here zeroes this employee's OT for this month.
  var otEligibilityByEmployee = getOtEligibilityForMonth_(year, month);

  // Same rule as the Report sheet: Active, or has data this month -- PLUS a
  // Special Allowance entry this month, PLUS a Historical Summary row this
  // month, so a deactivated employee given one final backdated allowance
  // (or who only ever has a backfilled pre-launch record) still shows up
  // here instead of it silently existing but never appearing on any Summary
  // view.
  var employees = getAllEmployees_().filter(function (emp) {
    // `in`, same presence check as the yearly path's allowanceTotalsByEmployee
    // (writeYearlySummaryData_/getDashboardSummaryData_ above) -- getAllowancesForMonth_
    // only ever sets a key when at least one entry matched, so this is
    // equivalent to the old `!!` here, but keeping one idiom everywhere
    // avoids relying on "this map happens to never store an empty array" to
    // stay true as a separate, undocumented invariant.
    return isTrue_(emp.Active) || !!logsByEmployee[emp.EmployeeID] || (emp.EmployeeID in allowancesByEmployee) || (emp.EmployeeID in historicalByEmployee);
  });

  employees = employees.slice().sort(function (a, b) {
    var groupA = reportSortGroup_(a, logsByEmployee[a.EmployeeID]);
    var groupB = reportSortGroup_(b, logsByEmployee[b.EmployeeID]);
    if (groupA !== groupB) return groupA - groupB;
    return String(a.EmployeeID).localeCompare(String(b.EmployeeID));
  });

  var COLS = 10 + LEAVE_COUNT_TYPES.length; // Employee, Department, Days Worked, Late Count, Over Count, OT (min), OT (Quarter), OT Pay (Baht), Special Allowance (Baht), Unpaid Leave Deduction (Baht), then one column per LEAVE_COUNT_TYPES entry
  var LATE_COUNT_COL = 4;
  var OVER_COUNT_COL = 5;
  var OT_PAY_COL = 8;
  var UNPAID_DEDUCTION_COL = 10;
  var rows = [['Employee', 'Department', 'Days Worked', 'Late Count', 'Over Count', 'OT (min)', 'OT (Quarter)', 'OT Pay (Baht)', 'Special Allowance (Baht)', 'Unpaid Leave Deduction (Baht)'].concat(LEAVE_COUNT_TYPES)];
  var lateHighlightRows = []; // sheet row numbers (1-indexed) where Late Count > 0, for the red highlight below
  var overHighlightRows = []; // sheet row numbers (1-indexed) where Over Count > 0, for the red highlight below
  var otPayHighlightRows = []; // sheet row numbers (1-indexed) where OT Pay > 0, for the light-green highlight below

  employees.forEach(function (emp) {
    var dayLogs = logsByEmployee[emp.EmployeeID] || {};
    // getEffectiveMonthTotals_ (HistoricalSummary.gs) returns this
    // employee's real computed totals, or their Historical Summary row's
    // totals if they have no real AttendanceLog/Schedule data this month --
    // see its own doc comment for the full precedence rule.
    var totals = getEffectiveMonthTotals_(emp, dayLogs, scheduledShiftsForMonth[emp.EmployeeID], daysInMonth, salaryByEmployee[emp.EmployeeID], scheduledShiftsForMonth, historicalByEmployee, otEligibilityByEmployee[emp.EmployeeID] !== false);
    var daysWorked = totals.daysWorked, lateCount = totals.lateCount, overCount = totals.overCount;
    var otMinutesTotal = totals.otMinutesTotal, otQuartersTotal = totals.otQuartersTotal;
    var otPay = totals.otPay;

    // sumRoundedAllowances_ (Allowances.gs) owns the "round each entry,
    // then sum" rule in exactly one place -- see its own doc comment for
    // why that matters (keeps this figure, the PDF's, and the Dashboard's
    // from ever quietly disagreeing by a cent on the same employee/month).
    // Independent of Historical Summary too -- Special Allowance always
    // comes from the Allowances sheet only, even for a backfilled month
    // (see getEffectiveMonthTotals_'s own doc comment).
    var specialAllowance = sumRoundedAllowances_(allowancesByEmployee[emp.EmployeeID]);
    var unpaidLeaveDeduction = totals.unpaidLeaveDeduction;
    var leaveCounts = totals.leaveCounts;
    var leaveCountValues = LEAVE_COUNT_TYPES.map(function (t) { return leaveCounts[t]; });
    rows.push([emp.Name + ' (' + emp.EmployeeID + ')', emp.Department, daysWorked, lateCount, overCount, otMinutesTotal, otQuartersTotal, otPay, specialAllowance, unpaidLeaveDeduction].concat(leaveCountValues));
    if (lateCount > 0) lateHighlightRows.push(startRow + rows.length - 1);
    if (overCount > 0) overHighlightRows.push(startRow + rows.length - 1);
    if (otPay > 0) otPayHighlightRows.push(startRow + rows.length - 1);
  });

  sheet.getRange(startRow, 1, rows.length, COLS).setValues(rows);
  sheet.getRange(startRow, 1, 1, COLS).setFontWeight('bold').setBackground('#ffe6dd');
  // Explicit 2-decimal format -- without this the cell can display OT Pay
  // rounded to a whole baht (Sheets' automatic number formatting, or
  // whatever format this column happened to inherit, doesn't reliably show
  // the real cents computeOtPay_/round2_ already computed), even though the
  // underlying stored value always has them. Refreshed on every write, same
  // "cosmetic formatting is safe to reapply every run" reasoning as the
  // dropdown/color refreshes elsewhere in this file.
  if (rows.length > 1) {
    sheet.getRange(startRow + 1, OT_PAY_COL, rows.length - 1, 1).setNumberFormat('#,##0.00');
    sheet.getRange(startRow + 1, UNPAID_DEDUCTION_COL, rows.length - 1, 1).setNumberFormat('#,##0.00');
  }

  if (lateHighlightRows.length > 0) {
    var lateA1Notations = lateHighlightRows.map(function (r) { return sheet.getRange(r, LATE_COUNT_COL).getA1Notation(); });
    var lateRangeList = sheet.getRangeList(lateA1Notations);
    lateRangeList.setBackground('#c0392b');
    lateRangeList.setFontColor('#ffffff');
  }

  if (overHighlightRows.length > 0) {
    var overA1Notations = overHighlightRows.map(function (r) { return sheet.getRange(r, OVER_COUNT_COL).getA1Notation(); });
    var overRangeList = sheet.getRangeList(overA1Notations);
    overRangeList.setBackground('#c0392b');
    overRangeList.setFontColor('#ffffff');
  }

  if (otPayHighlightRows.length > 0) {
    var a1Notations = otPayHighlightRows.map(function (r) { return sheet.getRange(r, OT_PAY_COL).getA1Notation(); });
    sheet.getRangeList(a1Notations).setBackground('#d9ead3');
  }

  autoResizeColumnsWithPadding_(sheet, COLS);
}

/**
 * Whole-year version of writeMonthlySummaryData_, for the Summary sheet's
 * "All" Month option -- same columns and highlight rules, but every number
 * is summed across all 12 months of the fiscal year starting in `year`
 * instead of just one. Reads AttendanceLog once (via aggregateYearSummary_)
 * rather than calling the monthly path 12 times, which would mean 12
 * full-sheet reads; leave counts still need 12 Schedule-sheet reads (see
 * countLeavesForYear_) since each month lives in its own sheet.
 */
function writeYearlySummaryData_(sheet, startRow, year) {
  var logSheet = getSheet_('AttendanceLog');
  var aggregated = aggregateYearSummary_(logSheet.getDataRange().getValues(), year);
  var totalsByEmployee = aggregated.totals;
  var monthsWithRealData = aggregated.monthsWithRealData;
  // leaveCountsAndDetailForYear_ directly, not the countLeavesForYear_
  // wrapper -- this view also needs its unpaidByMonth field (per-fiscal-
  // month Unpaid Leave day counts) to price the new Unpaid Leave
  // Deduction column below, same reasoning getDashboardSummaryData_'s
  // "All" branch already follows for its own copy of this same call.
  var leaveYearResult = leaveCountsAndDetailForYear_(year, monthsWithRealData);
  var leaveCountsByEmployee = leaveYearResult.counts;
  var unpaidByMonth = leaveYearResult.unpaidByMonth;
  // One Salary-sheet read per fiscal month (12 total), not per employee --
  // see getEffectiveYearTotals_'s own doc comment (HistoricalSummary.gs)
  // for why a Thai employee's OT pay has to be priced month-by-month rather
  // than against one whole-year salary.
  var fiscalMonths = getFiscalMonths_(year);
  var salaryCache = {};
  fiscalMonths.forEach(function (fm) {
    salaryCache[fm.calYear + '-' + fm.calMonth] = getSalaryForMonth_(fm.calYear, fm.calMonth);
  });
  // One Historical Summary read per fiscal month, not per employee -- same
  // "read once" reasoning as salaryCache just above (HistoricalSummary.gs).
  var historicalByMonth = {};
  fiscalMonths.forEach(function (fm) {
    historicalByMonth[fm.calYear + '-' + fm.calMonth] = getHistoricalSummaryForMonth_(fm.calYear, fm.calMonth);
  });
  // One Salary-sheet "OT Eligible" column read per fiscal month, same
  // "read once" reasoning as salaryCache/historicalByMonth just above.
  var otEligibilityCache = {};
  fiscalMonths.forEach(function (fm) {
    otEligibilityCache[fm.calYear + '-' + fm.calMonth] = getOtEligibilityForMonth_(fm.calYear, fm.calMonth);
  });
  // One read of the whole Allowances sheet for every employee's yearly
  // total, not one per employee -- see aggregateSpecialAllowancesForYear_'s
  // doc comment (Allowances.gs), same "read once" reasoning as
  // aggregateYearSummary_ just above for AttendanceLog. Computed here,
  // before the employee filter below, since that filter also needs it.
  var allowanceTotalsByEmployee = aggregateSpecialAllowancesForYear_(year);

  // Same rule as the monthly view, just "has data this YEAR" instead of
  // this month -- PLUS a Special Allowance entry this fiscal year, PLUS a
  // Historical Summary row in any fiscal month, same "a deactivated
  // employee with a late allowance entry must still show up" reasoning as
  // the monthly path (writeMonthlySummaryData_) just above.
  // Checked with `in`, not `!!...[id]` -- aggregateSpecialAllowancesForYear_
  // only ever sets a key when at least one real entry matched, but that
  // entry's rounded total can legitimately be exactly 0 (e.g. two entries
  // that net out, or a manually-zeroed correction row) -- `!!0` is false,
  // which would wrongly drop that employee from this filter despite real
  // rows existing for them.
  var employees = getAllEmployees_().filter(function (emp) {
    var hasHistorical = fiscalMonths.some(function (fm) {
      return !!(historicalByMonth[fm.calYear + '-' + fm.calMonth] || {})[emp.EmployeeID];
    });
    return isTrue_(emp.Active) || !!totalsByEmployee[emp.EmployeeID] || (emp.EmployeeID in allowanceTotalsByEmployee) || hasHistorical;
  });

  employees = employees.slice().sort(function (a, b) {
    var groupA = reportSortGroupFromTotal_(a, totalsByEmployee[a.EmployeeID]);
    var groupB = reportSortGroupFromTotal_(b, totalsByEmployee[b.EmployeeID]);
    if (groupA !== groupB) return groupA - groupB;
    return String(a.EmployeeID).localeCompare(String(b.EmployeeID));
  });

  var COLS = 10 + LEAVE_COUNT_TYPES.length; // Employee, Department, Days Worked, Late Count, Over Count, OT (min), OT (Quarter), OT Pay (Baht), Special Allowance (Baht), Unpaid Leave Deduction (Baht), then one column per LEAVE_COUNT_TYPES entry
  var LATE_COUNT_COL = 4;
  var OVER_COUNT_COL = 5;
  var OT_PAY_COL = 8;
  var UNPAID_DEDUCTION_COL = 10;
  var rows = [['Employee', 'Department', 'Days Worked', 'Late Count', 'Over Count', 'OT (min)', 'OT (Quarter)', 'OT Pay (Baht)', 'Special Allowance (Baht)', 'Unpaid Leave Deduction (Baht)'].concat(LEAVE_COUNT_TYPES)];
  var lateHighlightRows = [];
  var overHighlightRows = [];
  var otPayHighlightRows = [];

  var zeroLeaveCounts = {};
  LEAVE_COUNT_TYPES.forEach(function (t) { zeroLeaveCounts[t] = 0; });

  employees.forEach(function (emp) {
    // getEffectiveYearTotals_ (HistoricalSummary.gs) sums real numbers for
    // any fiscal month this employee has real data in, that employee's
    // Historical Summary row for any month they don't -- see its own doc
    // comment for the full precedence rule. unpaidByMonth[emp.EmployeeID]
    // feeds its own per-fiscal-month Unpaid Leave Deduction pricing, same
    // reasoning salaryCache gets passed in for OT Pay.
    var totals = getEffectiveYearTotals_(emp, fiscalMonths, totalsByEmployee[emp.EmployeeID], monthsWithRealData, salaryCache, historicalByMonth, otEligibilityCache, unpaidByMonth[emp.EmployeeID] || {});
    var otPay = totals.otPay;
    var specialAllowance = allowanceTotalsByEmployee[emp.EmployeeID] || 0;
    var leaveCounts = leaveCountsByEmployee[emp.EmployeeID] || zeroLeaveCounts;
    var leaveCountValues = LEAVE_COUNT_TYPES.map(function (t) { return leaveCounts[t]; });
    rows.push([emp.Name + ' (' + emp.EmployeeID + ')', emp.Department, totals.daysWorked, totals.lateCount, totals.overCount, totals.otMinutesTotal, totals.otQuartersTotal, otPay, specialAllowance, totals.unpaidLeaveDeduction].concat(leaveCountValues));
    if (totals.lateCount > 0) lateHighlightRows.push(startRow + rows.length - 1);
    if (totals.overCount > 0) overHighlightRows.push(startRow + rows.length - 1);
    if (otPay > 0) otPayHighlightRows.push(startRow + rows.length - 1);
  });

  sheet.getRange(startRow, 1, rows.length, COLS).setValues(rows);
  sheet.getRange(startRow, 1, 1, COLS).setFontWeight('bold').setBackground('#ffe6dd');
  // Same reasoning as writeMonthlySummaryData_'s identical line -- without
  // an explicit format, the cell can display OT Pay rounded to a whole
  // baht even though the stored value already has real cents.
  if (rows.length > 1) {
    sheet.getRange(startRow + 1, OT_PAY_COL, rows.length - 1, 1).setNumberFormat('#,##0.00');
    sheet.getRange(startRow + 1, UNPAID_DEDUCTION_COL, rows.length - 1, 1).setNumberFormat('#,##0.00');
  }

  if (lateHighlightRows.length > 0) {
    var lateA1Notations = lateHighlightRows.map(function (r) { return sheet.getRange(r, LATE_COUNT_COL).getA1Notation(); });
    var lateRangeList = sheet.getRangeList(lateA1Notations);
    lateRangeList.setBackground('#c0392b');
    lateRangeList.setFontColor('#ffffff');
  }

  if (overHighlightRows.length > 0) {
    var overA1Notations = overHighlightRows.map(function (r) { return sheet.getRange(r, OVER_COUNT_COL).getA1Notation(); });
    var overRangeList = sheet.getRangeList(overA1Notations);
    overRangeList.setBackground('#c0392b');
    overRangeList.setFontColor('#ffffff');
  }

  if (otPayHighlightRows.length > 0) {
    var yearlyA1Notations = otPayHighlightRows.map(function (r) { return sheet.getRange(r, OT_PAY_COL).getA1Notation(); });
    sheet.getRangeList(yearlyA1Notations).setBackground('#d9ead3');
  }

  autoResizeColumnsWithPadding_(sheet, COLS);
}

/** Same grouping as reportSortGroup_, but for aggregateYearSummary_'s pre-summed totals instead of a day-keyed dayLogs object. */
function reportSortGroupFromTotal_(emp, totals) {
  if (emp.Department === 'Japanese') return 0;
  return (totals && totals.otQuartersTotal) ? 1 : 2;
}

/**
 * Fiscal-year version of aggregateMonthLogs_ -- returns `{ totals:
 * { [employeeId]: { daysWorked, lateCount, otMinutesTotal, otQuartersTotal,
 * otByMonth, monthlyTotals } }, monthsWithRealData }` instead of a
 * day-keyed structure, since that's all writeYearlySummaryData_/
 * getDashboardSummaryData_'s "All" path need and it lets one pass over
 * AttendanceLog cover the whole fiscal year. "Year" here means the fiscal
 * year starting in it: `year` = 2026 covers April 1, 2026 through March 31,
 * 2027 (not the calendar year), to match the school's actual year boundary.
 * Same IN/OUT reconciliation rules as aggregateMonthLogs_ (earliest IN of
 * the day wins for the late flag, latest OUT wins for OT), just keyed by
 * exact date instead of day-of-month so different months don't collide on
 * day number.
 *
 * otByMonth: { '<calYear>-<calMonth>': { otMinutes, otQuarters } }, one
 * entry per fiscal month that had any OT -- exposed alongside the plain
 * yearly otMinutesTotal/otQuartersTotal sums specifically so a caller that
 * needs OT PAY (which can depend on a salary that changed partway through
 * the fiscal year -- see getSalaryForMonth_) can price each month at that
 * month's own rate and sum the results, instead of pricing one whole
 * year's worth of OT quarters at a single salary. This function stays
 * Department/Salary-agnostic itself (same as always) -- it only exposes
 * the raw per-month numbers; computeOtPay_ remains the one place the
 * actual Japanese/Thai pay formula lives.
 *
 * monthlyTotals: { '<calYear>-<calMonth>': { daysWorked, lateCount,
 * overCount } }, same per-month breakdown idea as otByMonth, just for the
 * other three flat totals. monthsWithRealData: top-level map (not nested
 * per employee, since every employee is checked against the same key
 * format) of '<employeeId>|<calYear>-<calMonth>' -> true for every
 * employee/month that has real AttendanceLog activity OR real Schedule
 * data this fiscal year. Both exist purely to let getEffectiveYearTotals_
 * (HistoricalSummary.gs) decide, per employee per fiscal month, whether to
 * use this function's real numbers or fall back to that employee's
 * Historical Summary row -- see that function's own doc comment.
 */
var FISCAL_YEAR_START_MONTH = 3; // April -- 0-indexed like Date.getMonth()

/**
 * This fiscal year's 12 calendar (year, month) pairs in order, 1-indexed
 * calMonth (matching getScheduledShiftsForMonth_/getSalaryForMonth_'s own
 * expectation) -- shared by aggregateYearSummary_ (Schedule-cache
 * population, OT-by-month bucketing) and by writeYearlySummaryData_/
 * getDashboardSummaryData_'s "All" path (building a matching Salary cache),
 * so the fiscal-to-calendar month math (Date construction, month-overflow
 * handling) lives in exactly one place instead of being re-derived
 * independently everywhere it's needed.
 */
function getFiscalMonths_(year) {
  var months = [];
  for (var m = 0; m < 12; m++) {
    var monthDate = new Date(year, FISCAL_YEAR_START_MONTH + m, 1);
    months.push({ calYear: monthDate.getFullYear(), calMonth: monthDate.getMonth() + 1 });
  }
  return months;
}

function aggregateYearSummary_(values, year) {
  var headers = values[0];
  var tsCol = headers.indexOf('Timestamp');
  var idCol = headers.indexOf('EmployeeID');
  var typeCol = headers.indexOf('Type');
  var lateCol = headers.indexOf('Late');
  var otMinutesCol = headers.indexOf('OTMinutes');
  var otQuartersCol = headers.indexOf('OTQuarters');

  var fiscalStart = new Date(year, FISCAL_YEAR_START_MONTH, 1);
  var fiscalEndExclusive = new Date(year + 1, FISCAL_YEAR_START_MONTH, 1); // next fiscal year's start -- everything before this is in range

  var byDate = {};
  // Break events collected per EMPLOYEE (not per day) across the whole
  // fiscal year, same reasoning as aggregateMonthLogs_'s own breakMinutes
  // pairing: a break that starts before midnight and ends after it would
  // otherwise land in two different day buckets and never find its match.
  // Paired into byDate[key].breakMinutes AFTER this loop, below.
  // KNOWN NARROW GAP: this function is called once per fiscal year and
  // rows are filtered to [fiscalStart, fiscalEndExclusive) above, so a break
  // spanning the fiscal-year boundary itself (BREAK_START 23:50 on Mar 31,
  // BREAK_END 00:10 on Apr 1) has its two halves land in different calls'
  // row sets and neither call sees both -- it silently contributes 0 minutes
  // to either fiscal year's Over Count/breakMinutes (the monthly Report/
  // Summary for the individual months is unaffected; aggregateMonthLogs_
  // pairs within a calendar month and doesn't hit this boundary). Accepted:
  // requires a break to straddle exactly midnight on Mar 31/Apr 1, and only
  // affects the yearly/"All" rollup, not any single month's data.
  var breakEventsByEmployee = {};
  // Marks '<employeeId>|<calYear>-<calMonth>' true whenever this employee
  // has ANY real AttendanceLog activity that calendar month (set below) or
  // any real Schedule entry that month (set further down, once scheduleCache
  // is populated) -- the signal getEffectiveYearTotals_ (HistoricalSummary.gs)
  // uses to decide, per employee per fiscal month, whether to use this
  // function's real numbers or fall back to that employee's Historical
  // Summary row instead. A top-level map (not nested per-employee) since
  // it's checked by every employee against the same shared key format.
  var monthsWithRealData = {};
  for (var i = 1; i < values.length; i++) {
    var ts = new Date(values[i][tsCol]);
    if (ts < fiscalStart || ts >= fiscalEndExclusive) continue;

    var employeeId = String(values[i][idCol]);
    var type = values[i][typeCol];
    var key = employeeId + '|' + ts.getMonth() + '|' + ts.getDate();

    // Every row in range touches byDate FIRST, break rows included -- same
    // as before break rows existed here, an employee whose only fiscal-year
    // activity is a single stray row (even an unpaired break event) still
    // gets a (zero-ish) entry, instead of silently vanishing from the
    // result below for having "no byDate entry at all".
    // year/month0/day (month0 duplicates what's already baked into `key`,
    // just unpacked) let the tally loop below look up each day's Schedule
    // override without re-parsing `key` or re-deriving the calendar year
    // from fiscal-month arithmetic.
    if (!byDate[key]) byDate[key] = { employeeId: employeeId, timeIn: null, timeOut: null, late: false, otMinutes: 0, otQuarters: 0, breakMinutes: 0, year: ts.getFullYear(), month0: ts.getMonth(), day: ts.getDate() };
    var entry = byDate[key];
    // Marked for every row type (IN/OUT/break), not just the ones that
    // affect daysWorked -- "this employee has SOME real activity logged
    // this month" is the question, independent of whether that activity
    // happens to net to a day worked (e.g. a lone forgotten-checkout row).
    monthsWithRealData[employeeId + '|' + entry.year + '-' + (entry.month0 + 1)] = true;

    if (type === 'IN') {
      if (!entry.timeIn || ts < entry.timeIn) {
        entry.timeIn = ts;
        entry.late = lateCol !== -1 ? isTrue_(values[i][lateCol]) : false;
      }
    } else if (type === 'OUT') {
      if (!entry.timeOut || ts > entry.timeOut) {
        entry.timeOut = ts;
        entry.otMinutes = otMinutesCol !== -1 ? Number(values[i][otMinutesCol]) || 0 : 0;
        entry.otQuarters = otQuartersCol !== -1 ? Number(values[i][otQuartersCol]) || 0 : 0;
      }
    } else if (type === 'BREAK_START' || type === 'BREAK_END') {
      if (!breakEventsByEmployee[employeeId]) breakEventsByEmployee[employeeId] = [];
      breakEventsByEmployee[employeeId].push({ ts: ts, type: type });
    }
  }

  // Pair each employee's break events chronologically across the whole
  // fiscal year -- same rule as aggregateMonthLogs_: sum every COMPLETE
  // BREAK_START->BREAK_END pair; an unmatched trailing BREAK_START (a
  // forgotten Back from Break) contributes nothing. Each completed pair's
  // minutes are attributed to the day its BREAK_START happened.
  Object.keys(breakEventsByEmployee).forEach(function (employeeId) {
    var events = breakEventsByEmployee[employeeId];
    events.sort(function (a, b) { return a.ts.getTime() - b.ts.getTime(); });
    var openStart = null;
    for (var e = 0; e < events.length; e++) {
      if (events[e].type === 'BREAK_START') {
        openStart = events[e].ts;
      } else if (openStart) {
        var minutes = Math.round((events[e].ts.getTime() - openStart.getTime()) / 60000);
        var startKey = employeeId + '|' + openStart.getMonth() + '|' + openStart.getDate();
        if (!byDate[startKey]) byDate[startKey] = { employeeId: employeeId, timeIn: null, timeOut: null, late: false, otMinutes: 0, otQuarters: 0, breakMinutes: 0, year: openStart.getFullYear(), month0: openStart.getMonth(), day: openStart.getDate() };
        byDate[startKey].breakMinutes += minutes;
        openStart = null;
      }
    }
  });

  // Single spot for the scheduleCache key format, used at every one of its
  // three touch points below (population + two lookups) so they can't
  // independently drift the way the fiscal-month math and day-column
  // matching elsewhere in this diff once did before being consolidated.
  function scheduleCacheKey_(calYear, calMonth) { return calYear + '-' + calMonth; }

  // Fiscal months' calYear/calMonth pairs (1-indexed calMonth, matching
  // getScheduledShiftsForMonth_'s expectation), computed once and reused by
  // both the schedule-cache population right below and the day-synthesis
  // second pass further down -- avoids deriving the same fiscal-to-calendar
  // month math (Date construction, month-overflow handling) in two places
  // that could otherwise drift apart.
  var fiscalMonths = getFiscalMonths_(year);

  // Fetches each fiscal month's "Schedule YYYY-MM" sheet exactly once,
  // cached by scheduleCacheKey_ -- shared by the tally loop below (to apply
  // the same Event/Special "no Late/no OT" override every other Late/OT
  // view already applies live, see isNoLateNoOtShift_) and the day-synthesis
  // second pass further down, so this reads each month's Schedule sheet
  // once total for the whole function, not once per pass.
  var scheduleCache = {};
  fiscalMonths.forEach(function (fm) {
    scheduleCache[scheduleCacheKey_(fm.calYear, fm.calMonth)] = getScheduledShiftsForMonth_(fm.calYear, fm.calMonth);
  });

  // Every employee, fetched once here and reused by both this presence pass
  // and the Event-day second pass further down.
  var employees = getAllEmployees_();

  // Marks monthsWithRealData from real SCHEDULE presence too, not just
  // AttendanceLog activity (set in the main loop above) -- a month whose
  // only real data is e.g. a Leave day nobody punched would otherwise look
  // exactly like a month with nothing on file at all, wrongly falling back
  // to that employee's Historical Summary row even though real Schedule
  // data for that employee/month genuinely exists.
  fiscalMonths.forEach(function (fm) {
    var key = scheduleCacheKey_(fm.calYear, fm.calMonth);
    var shiftsForMonth = scheduleCache[key];
    employees.forEach(function (emp) {
      if (shiftsForMonth[emp.EmployeeID] && Object.keys(shiftsForMonth[emp.EmployeeID]).length > 0) {
        monthsWithRealData[emp.EmployeeID + '|' + key] = true;
      }
    });
  });

  var result = {};
  for (var key in byDate) {
    var entry = byDate[key];
    if (!result[entry.employeeId]) result[entry.employeeId] = { daysWorked: 0, lateCount: 0, overCount: 0, otMinutesTotal: 0, otQuartersTotal: 0, otByMonth: {}, monthlyTotals: {} };
    var totals = result[entry.employeeId];

    // Every other Late/OT view (per-month Report, per-month Summary,
    // Dashboard Daily) re-derives this live from the current Schedule sheet
    // on every read, so editing a day's cell to Event/Special fixes what
    // they show immediately -- this yearly rollup used to just trust
    // whatever Late/OTMinutes/OTQuarters happened to already be stored on
    // the AttendanceLog row, which only reflects that override AFTER
    // Recompute has actually run for that month. Matching the other views
    // here means the "All" total is correct immediately too, not just after
    // a Recompute. Looked up here (before the daysWorked check right below,
    // not just before the Late/OT check it was originally added for) since
    // daysWorked now needs the same per-day schedule string too -- see its
    // own comment just below.
    var byDayForEntry = scheduleCache[scheduleCacheKey_(entry.year, entry.month0 + 1)];
    var scheduledShiftForEntry = (byDayForEntry && byDayForEntry[entry.employeeId] && byDayForEntry[entry.employeeId][entry.day]) || '';

    // Per-fiscal-month daysWorked/lateCount/overCount, parallel to
    // otByMonth below -- getEffectiveYearTotals_ (HistoricalSummary.gs)
    // needs these broken out by month (not just summed into the flat
    // totals below) so it can swap in a Historical Summary row for just the
    // months this employee has no real data in, month by month, rather
    // than an all-or-nothing choice for the whole year.
    var monthKey = entry.year + '-' + (entry.month0 + 1);
    if (!totals.monthlyTotals[monthKey]) totals.monthlyTotals[monthKey] = { daysWorked: 0, lateCount: 0, overCount: 0 };
    var monthTotals = totals.monthlyTotals[monthKey];

    // Same Leave-wins-over-a-real-punch rule as sumMonthTotals_'s single-
    // month equivalent (see its own comment) -- a day marked as a full-day
    // Leave type never counts as a Day Worked here either, even with a real
    // timeIn, so the "All" (fiscal year) rollup can't disagree with any
    // single month's own Summary about the same employee/day.
    if (entry.timeIn && FULL_DAY_OFF_SHIFTS.indexOf(scheduledShiftForEntry) === -1) { totals.daysWorked++; monthTotals.daysWorked++; }
    if (entry.breakMinutes > DAILY_BREAK_BUDGET_MINUTES) { totals.overCount++; monthTotals.overCount++; }

    var isNoLateOtDay = isNoLateNoOtShift_(scheduledShiftForEntry);

    if (entry.late && !isNoLateOtDay) { totals.lateCount++; monthTotals.lateCount++; }
    if (!isNoLateOtDay) {
      totals.otMinutesTotal += entry.otMinutes;
      totals.otQuartersTotal += entry.otQuarters;
      // Same numbers, also bucketed by the calendar month they actually
      // happened in -- see otByMonth's own doc comment above (this
      // function's doc block) for why: OT PAY needs to price each month's
      // quarters at that month's own salary, not the whole year's quarters
      // at one salary.
      if (!totals.otByMonth[monthKey]) totals.otByMonth[monthKey] = { otMinutes: 0, otQuarters: 0 };
      totals.otByMonth[monthKey].otMinutes += entry.otMinutes;
      totals.otByMonth[monthKey].otQuarters += entry.otQuarters;
    }
  }

  // Second pass: Event-scheduled days still count as a full day worked no
  // matter what (or how little) got actually logged, same rule as
  // sumMonthTotals_ applies for a single month -- including a day with NO
  // AttendanceLog rows at all (never shows up in byDate above), and the edge
  // case of a stray OUT-only row with no matching IN (byDate has an entry,
  // but entry.timeIn is null so the first pass above didn't count it).
  // Reuses scheduleCache from above (no extra Schedule-sheet reads). Skipped
  // only when byDate already has a REAL IN for that day -- a genuine Event
  // punch already has entry.timeIn forced to the shift's own start time
  // (see eventShiftOverrideTimestamp_) and was already counted by the first
  // pass, so this never double-counts that case.
  fiscalMonths.forEach(function (fm) {
    var calYear = fm.calYear, calMonth = fm.calMonth;
    var daysInThisMonth = new Date(calYear, calMonth, 0).getDate();
    var shiftsForMonth = scheduleCache[scheduleCacheKey_(calYear, calMonth)];
    var monthKey = scheduleCacheKey_(calYear, calMonth);

    employees.forEach(function (emp) {
      var byDay = shiftsForMonth[emp.EmployeeID];
      if (!byDay) return;
      for (var d = 1; d <= daysInThisMonth; d++) {
        if (!isEventShift_(byDay[d])) continue;
        var dateKey = emp.EmployeeID + '|' + (calMonth - 1) + '|' + d; // 0-indexed month, matching the `key` format above
        if (byDate[dateKey] && byDate[dateKey].timeIn) continue;
        if (!result[emp.EmployeeID]) result[emp.EmployeeID] = { daysWorked: 0, lateCount: 0, overCount: 0, otMinutesTotal: 0, otQuartersTotal: 0, otByMonth: {}, monthlyTotals: {} };
        result[emp.EmployeeID].daysWorked++;
        if (!result[emp.EmployeeID].monthlyTotals[monthKey]) result[emp.EmployeeID].monthlyTotals[monthKey] = { daysWorked: 0, lateCount: 0, overCount: 0 };
        result[emp.EmployeeID].monthlyTotals[monthKey].daysWorked++;
      }
    });
  });

  return { totals: result, monthsWithRealData: monthsWithRealData };
}

/**
 * OT pay in baht for one employee's month (Summary sheet's "OT Pay (Baht)").
 * - Japanese: OT minutes x JP_OT_BAHT_PER_MIN -- flat rate, no Salary needed,
 *   so always a number (0 when they had no OT), and salaryForMonth is never
 *   even looked at for this branch.
 * - Everyone else (Thai): OT quarters x (salaryForMonth / THAI_OT_QUARTER_DIVISOR).
 *   salaryForMonth is THAT MONTH's salary (getSalaryForMonth_, Attendance.gs
 *   -- the "Salary YYYY-MM" sheet), not a live read off the Employees sheet:
 *   a Thai employee's salary changes over time (raises), and every OT Pay
 *   figure for a past month has to stay fixed to what that month's actual
 *   salary was, even after a later raise. A missing/blank/zero
 *   salaryForMonth returns '' so the cell stays empty (not eligible --
 *   deliberately not 0) rather than silently showing a wrong number --
 *   this is also the correct, intended behavior for "nobody ever filled in
 *   a salary for this employee this month", not just an edge case to guard.
 */
function computeOtPay_(emp, otMinutesTotal, otQuartersTotal, salaryForMonth) {
  if (emp.Department === 'Japanese') {
    return round2_(otMinutesTotal * JP_OT_BAHT_PER_MIN);
  }
  var salary = Number(salaryForMonth);
  if (!(salary > 0)) return ''; // no salary on file for this month -> not eligible for OT pay
  return round2_(otQuartersTotal * (salary / THAI_OT_QUARTER_DIVISOR));
}

/**
 * Unpaid Leave deduction in baht for one employee's month (Summary sheet's
 * "Unpaid Leave Deduction (Baht)") -- salaryForMonth / 30 x unpaidLeaveDays,
 * the same per-day-rate convention the company already uses for payroll.
 * Unlike computeOtPay_ there's no flat/per-quarter split by department --
 * this deduction needs every employee's Salary cell filled in going
 * forward (previously only Thai staff needed one, for OT pay).
 *
 * Japanese currently uses this SAME /30 formula as an explicit interim
 * decision (admin, 2026-11-13), not because it's necessarily the right
 * long-term rule for Japanese payroll -- it shipped first as "not
 * eligible" (always '') for Japanese until a real formula was decided,
 * then the admin opted to use the Thai formula everywhere for now rather
 * than leave it uncomputed. `emp` is still threaded through every call
 * site for this reason -- if a department-specific Japanese formula is
 * decided later, it's a one-function change here, nothing else needs
 * touching.
 *
 * A missing/blank/zero salaryForMonth returns '' same as computeOtPay_ --
 * "not eligible" (no salary on file), never a silent 0.
 */
function computeUnpaidLeaveDeduction_(emp, salaryForMonth, unpaidLeaveDays) {
  var salary = Number(salaryForMonth);
  if (!(salary > 0)) return '';
  return round2_(salary / 30 * (unpaidLeaveDays || 0));
}

function round2_(n) {
  return Math.round(n * 100) / 100;
}

/**
 * Monthly shift schedule: admin fills this sheet in ahead of time (one row per
 * employee, one column per day, each cell picked from a dropdown of SHIFTS).
 * getScheduledShift_ reads it back at check-in time to auto-apply the shift
 * and compute lateness, so employees no longer pick their own shift.
 */
/**
 * Safe to call anytime -- never wipes cells the admin already filled in, only
 * adds rows for employees who are Active and not already on the sheet. So an
 * employee who joins (or is reactivated) mid-month just needs Create/Update
 * Schedule + Salary Sheet run again for that month -- their row gets added at
 * that point, with earlier days blank since there's nothing to schedule for them
 * before they existed. Employees who go inactive mid-month keep whatever row
 * they already have -- rows are never removed, only skipped when adding new
 * ones for a future run.
 */
var BRANCH_DEPT_COLORS = {
  'PP|Japanese': '#00ff00',
  'PP|Thai': '#ffff00',
  'TL|Japanese': '#b4a7d6',
  'TL|Thai': '#ead1dc'
};

/**
 * Colors columns A (EmployeeID) and B (Name) by Branch+Department, one row
 * at a time so it works regardless of row order. Header row (row 1) is
 * never touched. Employees with a Branch/Department combo not in
 * BRANCH_DEPT_COLORS (blank Branch, etc.) are left uncolored.
 */
function applyBranchDeptColors_(sheet, values, headers) {
  var idCol = headers.indexOf('EmployeeID');
  if (idCol === -1) return;

  var employeesById = {};
  getAllEmployees_().forEach(function (emp) { employeesById[String(emp.EmployeeID)] = emp; });

  var rangesByColor = {};
  for (var i = 1; i < values.length; i++) {
    var emp = employeesById[String(values[i][idCol])];
    if (!emp) continue;
    var color = BRANCH_DEPT_COLORS[emp.Branch + '|' + emp.Department];
    if (!color) continue;
    if (!rangesByColor[color]) rangesByColor[color] = [];
    rangesByColor[color].push('A' + (i + 1) + ':B' + (i + 1));
  }

  Object.keys(rangesByColor).forEach(function (color) {
    sheet.getRangeList(rangesByColor[color]).setBackground(color);
  });
}

/**
 * Sort key for a Schedule row's employee: [branchIndex, deptIndex] --
 * Branch in BRANCHES order (unrecognized/blank last), then Japanese before
 * Thai within each branch. Employee ID is the final tiebreaker wherever this
 * is used. Shared by buildScheduleSheet_'s new-sheet path and its
 * existing-sheet re-sort, so the two orderings can never drift apart.
 */
function scheduleSortKey_(emp) {
  var branchIndex = emp ? BRANCHES.indexOf(emp.Branch) : -1;
  if (branchIndex === -1) branchIndex = BRANCHES.length;
  var deptIndex = emp && emp.Department === 'Japanese' ? 0 : emp && emp.Department === 'Thai' ? 1 : 2;
  return [branchIndex, deptIndex];
}

/**
 * True for an employee who's still Inactive right now but should already
 * appear on a Schedule/Salary sheet being built for (year, month) -- someone
 * pre-created with a future Start date (menuAddNewEmployee_'s optional
 * FirstWorkingDay prompt) whose first day falls within or before the END of
 * the month being built. Without this, an admin who runs "Create/Update
 * Schedule + Salary Sheet" for next month BEFORE the daily
 * applyScheduledActivations_ sweep flips them Active (which only happens ON
 * their actual start date, not before) would get a sheet silently missing
 * that row entirely -- a real gap reported 2026-12-03. Once the sweep does
 * flip them Active, this returns false and the plain isTrue_(emp.Active)
 * check below covers them instead -- no double counting, since both
 * builders' "only add rows not already on the sheet" logic skips anyone
 * already appended.
 *
 * Mirrors applyScheduledActivations_'s own guards (Admin.gs) for the exact
 * same reason: an already-departed employee's old FirstWorkingDay from their
 * original hire must never resurrect them onto a sheet built for a month
 * after they left. FirstWorkingDay is no longer cleared on activation
 * (2026-12-15), so that is now enforced by LastWorkingDay plus
 * isPendingFirstWorkingDay_'s grace window, not by the date being gone.
 */
function isUpcomingHireForMonth_(emp, year, month) {
  if (isTrue_(emp.Active)) return false;
  if (emp.LastWorkingDay) return false;
  var firstDayRaw = emp.FirstWorkingDay;
  if (!firstDayRaw) return false;
  var firstDay = new Date(firstDayRaw);
  if (isNaN(firstDay.getTime())) return false;
  var firstDayOnly = new Date(firstDay.getFullYear(), firstDay.getMonth(), firstDay.getDate());
  var now = new Date();
  if (!isPendingFirstWorkingDay_(firstDayOnly, new Date(now.getFullYear(), now.getMonth(), now.getDate()))) return false;
  var monthEnd = new Date(year, month, 0); // day 0 of next month == last day of this month
  return firstDayOnly.getTime() <= monthEnd.getTime();
}

function buildScheduleSheet_(year, month) {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheetName = 'Schedule ' + year + '-' + (month < 10 ? '0' + month : String(month));
  var daysInMonth = new Date(year, month, 0).getDate();
  var employees = getAllEmployees_().filter(function (emp) { return isTrue_(emp.Active) || isUpcomingHireForMonth_(emp, year, month); });

  // Row order: Branch (BRANCHES order, unrecognized/blank last), then
  // Japanese before Thai within each branch, then Employee ID.
  employees = employees.slice().sort(function (a, b) {
    var keyA = scheduleSortKey_(a), keyB = scheduleSortKey_(b);
    if (keyA[0] !== keyB[0]) return keyA[0] - keyB[0];
    if (keyA[1] !== keyB[1]) return keyA[1] - keyB[1];
    return String(a.EmployeeID).localeCompare(String(b.EmployeeID));
  });

  var existing = ss.getSheetByName(sheetName);
  // A tab that already exists but has zero data rows (getLastRow() === 0)
  // means a PREVIOUS run got as far as ss.insertSheet(sheetName) below but
  // was interrupted before writing anything into it -- most likely the
  // transient "Service Spreadsheets timed out" error retryTransientSheetsError_
  // (this file) is built to retry past: its own doc comment names
  // buildSalarySheet_ as a function this has actually struck in production,
  // and buildScheduleSheet_ runs the exact same insertSheet-then-write shape
  // right below. On retry, buildScheduleSheet_ gets called again, finds the
  // now-existing-but-empty tab, and used to take the branch below as if it
  // already had a real header row -- `values[0]` on a truly empty sheet is
  // just [''], so `headers.length` (1) then disagreed with each new row's
  // real width (2 + daysInMonth columns) the moment it tried to write them,
  // throwing "number of columns... does not match the number of columns in
  // the range" instead of just finishing the job. Treating an empty existing
  // tab the same as "doesn't exist yet" -- reusing it below instead of a
  // fresh insertSheet, since the name is already taken -- routes this case
  // through the clean first-time-build path instead.
  var existingIsEmpty = !!(existing && existing.getLastRow() === 0);
  if (existing && !existingIsEmpty) {
    var values = existing.getDataRange().getValues();
    var headers = values[0];
    var idCol = headers.indexOf('EmployeeID');
    var existingIds = {};
    for (var i = 1; i < values.length; i++) existingIds[String(values[i][idCol])] = true;

    var newRows = employees
      .filter(function (emp) { return !existingIds[emp.EmployeeID]; })
      .map(function (emp) {
        var row = [emp.EmployeeID, emp.Name];
        for (var d = 1; d <= daysInMonth; d++) row.push('');
        return row;
      });
    if (newRows.length > 0) {
      var startRow = existing.getLastRow() + 1;
      existing.getRange(startRow, 1, newRows.length, headers.length).setValues(newRows);
    }

    // Re-sort the whole sheet (existing rows + whatever just got appended)
    // into Branch/Department/EmployeeID order every time this runs -- moves
    // each employee's whole row (every day's shift together) as one unit, so
    // nothing gets mismatched. Used to be a separate "Reorder Schedule by
    // Branch/Department" menu item; folded in here since re-running this
    // command is already the normal way to add someone mid-month, so the
    // sheet may as well always come out sorted instead of needing a second
    // manual step afterward.
    var employeesById = {};
    getAllEmployees_().forEach(function (emp) { employeesById[String(emp.EmployeeID)] = emp; });
    var freshValues = existing.getDataRange().getValues();
    var dataRows = freshValues.slice(1);
    if (dataRows.length > 0) {
      dataRows.sort(function (rowA, rowB) {
        var keyA = scheduleSortKey_(employeesById[String(rowA[idCol])]);
        var keyB = scheduleSortKey_(employeesById[String(rowB[idCol])]);
        if (keyA[0] !== keyB[0]) return keyA[0] - keyB[0];
        if (keyA[1] !== keyB[1]) return keyA[1] - keyB[1];
        return String(rowA[idCol]).localeCompare(String(rowB[idCol]));
      });
      existing.getRange(2, 1, dataRows.length, headers.length).setValues(dataRows);
    }

    // Colors and the dropdown list are cosmetic/validation only -- safe to
    // refresh across the whole sheet every time. Never touches any shift
    // value already filled in, so a sheet made before "Event" was added to
    // SHIFTS picks up the new option too.
    if (existing.getLastRow() > 1) {
      var refreshedRule = SpreadsheetApp.newDataValidation().requireValueInList(SHIFTS, true).setAllowInvalid(true).build();
      existing.getRange(2, 3, existing.getLastRow() - 1, daysInMonth).setDataValidation(refreshedRule);
    }
    applyWeekendColors_(existing, 1, existing.getLastRow(), year, month, daysInMonth);
    if (existing.getLastRow() > 1) {
      applyBranchDeptColors_(existing, existing.getDataRange().getValues(), headers);
      applyLeaveHolidayConditionalFormat_(existing, 2, existing.getLastRow() - 1, daysInMonth);
    }
    return sheetName;
  }

  var header = ['EmployeeID', 'Name'];
  for (var d = 1; d <= daysInMonth; d++) header.push(d);

  var rows = [header];
  employees.forEach(function (emp) {
    var row = [emp.EmployeeID, emp.Name];
    for (var d = 1; d <= daysInMonth; d++) row.push('');
    rows.push(row);
  });

  // existingIsEmpty: reuse the already-created-but-blank tab from an
  // interrupted earlier run instead of insertSheet, which would otherwise
  // throw "A sheet with this name already exists" -- see the doc comment on
  // existingIsEmpty's declaration above for why this tab can exist yet be
  // empty in the first place.
  var sheet = existingIsEmpty ? existing : ss.insertSheet(sheetName);
  sheet.getRange(1, 1, rows.length, header.length).setValues(rows);
  sheet.setFrozenRows(1);
  sheet.setFrozenColumns(2);

  if (rows.length > 1) {
    var rule = SpreadsheetApp.newDataValidation().requireValueInList(SHIFTS, true).setAllowInvalid(true).build();
    sheet.getRange(2, 3, rows.length - 1, daysInMonth).setDataValidation(rule);
  }

  applyWeekendColors_(sheet, 1, rows.length, year, month, daysInMonth);
  if (rows.length > 1) {
    applyBranchDeptColors_(sheet, rows, header);
    applyLeaveHolidayConditionalFormat_(sheet, 2, rows.length - 1, daysInMonth);
  }

  sheet.autoResizeColumns(1, 2);
  return sheetName;
}

/**
 * Monthly Salary sheet: EmployeeID | Name | Salary, one row per Active
 * employee -- same Year/Month-picked, create-or-append contract as
 * buildScheduleSheet_ just above (never overwrites a value an admin already
 * entered, only adds rows for employees not already on this month's
 * sheet), but far simpler since Salary is one value per employee per
 * month, not one column per day. Exists so OT Pay for a given month can be
 * priced at THAT month's salary (getSalaryForMonth_, Attendance.gs)
 * instead of always reading today's Employees.Salary, which would
 * otherwise retroactively change every past month's OT Pay the moment a
 * Thai employee's salary changes.
 *
 * Every newly-added row (new sheet, or a newly-added employee on an
 * existing sheet) is seeded rather than left blank: the employee's own
 * entry on the immediately-preceding calendar month's Salary sheet if one
 * exists, else -- ONLY when `year`/`month` is the CURRENT real calendar
 * month -- their current Employees.Salary (the one-time migration path for
 * whoever already had a salary on file before this feature existed), else
 * blank. A month where nobody got a raise then needs zero manual data
 * entry -- an admin only ever has to type something when a salary actually
 * changes.
 *
 * The Employees.Salary fallback is deliberately NOT used for a past (or
 * future) month that has no prior Salary-sheet entry at all -- a real bug
 * caught in review: Employees.Salary only ever holds "whatever the salary
 * is right now," so backfilling/reprinting an OLD month (e.g. January) at
 * any point AFTER a later raise would otherwise silently seed that old
 * month with the NEW, post-raise salary -- exactly the retroactive-change
 * problem this whole feature exists to eliminate. For the current month,
 * "right now" IS correct by definition, so the fallback is safe there and
 * nowhere else; an old month with no data simply stays blank (no OT pay)
 * until someone enters the real historical figure.
 */
function buildSalarySheet_(year, month) {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheetName = 'Salary ' + year + '-' + (month < 10 ? '0' + month : String(month));
  var employees = getAllEmployees_().filter(function (emp) { return isTrue_(emp.Active) || isUpcomingHireForMonth_(emp, year, month); });

  // Same Branch/Department/EmployeeID ordering as the Schedule sheet
  // (scheduleSortKey_ above) -- one consistent admin experience across
  // both, rather than a second, independent sort rule.
  employees = employees.slice().sort(function (a, b) {
    var keyA = scheduleSortKey_(a), keyB = scheduleSortKey_(b);
    if (keyA[0] !== keyB[0]) return keyA[0] - keyB[0];
    if (keyA[1] !== keyB[1]) return keyA[1] - keyB[1];
    return String(a.EmployeeID).localeCompare(String(b.EmployeeID));
  });

  var prevYear = month === 1 ? year - 1 : year;
  var prevMonth = month === 1 ? 12 : month - 1;
  var prevSalaryByEmployee = getSalaryForMonth_(prevYear, prevMonth);
  var now = new Date();
  var isCurrentCalendarMonth = year === now.getFullYear() && month === now.getMonth() + 1;
  function seedSalary_(emp) {
    if (prevSalaryByEmployee[emp.EmployeeID] > 0) return prevSalaryByEmployee[emp.EmployeeID];
    if (!isCurrentCalendarMonth) return ''; // see this function's own doc comment above -- never seed an old/future month from "today's" Employees.Salary
    var legacy = Number(String(emp.Salary == null ? '' : emp.Salary).replace(/,/g, '').trim());
    return legacy > 0 ? legacy : '';
  }
  // "OT Eligible" (column D) is the opposite of Salary -- it NEVER seeds
  // from last month's sheet, always TRUE for a brand new row (new employee,
  // or a freshly built month), regardless of what any other month says.
  // This is deliberate: it's a per-month admin correction (e.g. "this one
  // employee earned real OT this month but we're not paying it"), not a
  // standing fact like a salary that should carry forward until changed.
  // Read getEffectiveMonthTotals_/getEffectiveYearTotals_ (HistoricalSummary.gs)
  // for how this zeroes OT everywhere it's aggregated once set FALSE.
  var OT_ELIGIBLE_HEADER_NOTE = 'Per-month override. Set FALSE to make this employee\'s OT for THIS month read as zero everywhere it is aggregated (Summary tab, Dashboard, Print Employee Report PDF, Kiosk My Schedule) -- without touching the real AttendanceLog data. Different from the Employees sheet\'s own "OTEligible" column, which is global/live and controls whether OT is ever recorded in the first place.';

  var existing = ss.getSheetByName(sheetName);
  // Same existing-but-empty case as buildScheduleSheet_'s identical check
  // just above in this file -- see that one's doc comment for the full
  // story. Here it's silent rather than a thrown error: `startRow` below
  // computes as existing.getLastRow() + 1 = 0 + 1 = 1 on a blank tab, so the
  // first batch of real employee rows landed directly on row 1 -- the row
  // meant to be the header -- with nothing ever pointing at why a brand new
  // Salary sheet's header read "EMP004 | SHUNYA | ..." instead of
  // "EmployeeID | Name | Salary" (confirmed 2026-11-06 from a live sheet
  // showing exactly that). Column D's header text still looked fine either
  // way, since that's written separately below via an unconditional
  // getRange(1, 4).setValue(...) that always targets row 1 regardless of
  // what row 1 actually holds.
  var existingIsEmpty = !!(existing && existing.getLastRow() === 0);
  if (existing && !existingIsEmpty) {
    // One-time per-sheet migration for a sheet built before the "OT
    // Eligible" column existed. Detected by COLUMN COUNT, not header text --
    // the old shape is exactly 4 columns (EmployeeID, Name, Salary, the live
    // OT-per-quarter formula); the new shape is 5 (those same four, plus
    // "OT Eligible" inserted BEFORE the formula column, shifting it from D
    // to E). insertColumnBefore(4) only ever runs when the sheet is still
    // genuinely 4 columns wide -- checking header text instead would wrongly
    // re-trigger a second insert if an earlier run inserted the column but
    // was interrupted (execution timeout, error) before ever writing its
    // header, corrupting the sheet further on retry. This mirrors the
    // "Service Spreadsheets timed out" failure this exact function already
    // hit once in production (see existingIsEmpty's doc comment above) --
    // every step below needs to tolerate being re-run from a half-finished
    // state just as safely.
    if (existing.getLastColumn() === 4) {
      existing.insertColumnBefore(4);
    }

    var values = existing.getDataRange().getValues();
    var headers = values[0];
    var idCol = headers.indexOf('EmployeeID');
    var existingIds = {};
    for (var i = 1; i < values.length; i++) existingIds[String(values[i][idCol])] = true;

    var newRows = employees
      .filter(function (emp) { return !existingIds[emp.EmployeeID]; })
      .map(function (emp) { return [emp.EmployeeID, emp.Name, seedSalary_(emp), true]; });
    if (newRows.length > 0) {
      var startRow = existing.getLastRow() + 1;
      // A sheet that's had unused rows trimmed off (normal spreadsheet
      // tidying) can have a max row count smaller than startRow + however
      // many new rows are about to be appended -- getRange then throws
      // "coordinates outside the dimensions of the sheet" (the same bug
      // class the All-Employees PDF generator hit earlier this session)
      // instead of Apps Script auto-growing the sheet the way typing
      // beyond the edge in the UI does.
      var neededRows = startRow + newRows.length - 1;
      if (existing.getMaxRows() < neededRows) {
        existing.insertRowsAfter(existing.getMaxRows(), neededRows - existing.getMaxRows());
      }
      existing.getRange(startRow, 1, newRows.length, 4).setValues(newRows);
    }
    // Fill in ONLY genuinely blank "OT Eligible" cells with TRUE -- the
    // blank cells insertColumnBefore just created above on a migrated
    // sheet, plus (defensively) any row that somehow still lacks a value.
    // Deliberately NOT a blanket overwrite of the whole column, unlike the
    // cosmetic formatting/header refreshes elsewhere in this function --
    // this column holds real admin corrections (e.g. one employee's one
    // month flipped to FALSE), and re-seeding the whole column on every
    // run would silently reset that back to TRUE the next time anyone
    // re-runs this command for any unrelated reason (even just adding one
    // new employee, or rebuilding a different month via the "All" option).
    if (existing.getLastRow() > 1) {
      var otEligibleRange = existing.getRange(2, 4, existing.getLastRow() - 1, 1);
      var otEligibleValues = otEligibleRange.getValues();
      var otEligibleChanged = false;
      for (var oe = 0; oe < otEligibleValues.length; oe++) {
        if (otEligibleValues[oe][0] === '') { otEligibleValues[oe][0] = true; otEligibleChanged = true; }
      }
      if (otEligibleChanged) otEligibleRange.setValues(otEligibleValues);
    }
    // Whole column, not just the newly-appended rows -- #,##0.00 (not the
    // whole-baht #,##0 this used before a real salary turned out to have
    // its own cents, e.g. 19599.30 displaying as "19,599") is refreshed
    // across every data row every run, so a sheet created before this fix
    // picks it up too, same "cosmetic formatting is safe to reapply every
    // run" reasoning as the dropdown/color refreshes elsewhere in this file.
    if (existing.getLastRow() > 1) {
      existing.getRange(2, 3, existing.getLastRow() - 1, 1).setNumberFormat('#,##0.00');
    }

    // Re-sort the whole sheet (existing rows + whatever just got appended)
    // every time this runs -- same reasoning as buildScheduleSheet_'s
    // identical re-sort pass. Deliberately A:D ONLY (the 4 stored-value
    // columns), never touching column E here -- an earlier version of this
    // resort (back when "OT Eligible" didn't exist yet and D itself was the
    // formula column) read the WHOLE row including the formula column via
    // getValues() (which returns each formula's last-COMPUTED result, not
    // the formula text) and wrote that back with setValues(), silently
    // flattening its live "=IF(C..=\"\",\"\",ROUND(C../640,2))" formulas into
    // frozen static numbers on every single run -- exactly the
    // "self-updating, never needs a re-run" behavior this column exists
    // for, undone by the very re-run meant to maintain it. Column E is
    // rebuilt fresh from scratch AFTER this resort completes (below)
    // instead, so it only ever gets REAL live formulas, never a stale
    // snapshot. A smaller side benefit: a narrower write is less data moved
    // in the single most expensive call in this function, which matters
    // because this exact call is the prime suspect for a "Service
    // Spreadsheets timed out" failure this function hit in production on a
    // populated sheet (recovered via Version History) -- less data at risk
    // in the one write that rewrites every existing row at once.
    var employeesById = {};
    getAllEmployees_().forEach(function (emp) { employeesById[String(emp.EmployeeID)] = emp; });
    // A:D (4 cols, not 3) -- the OT Eligible value in D must travel WITH
    // its own employee's row through this resort, same reason EmployeeID/
    // Name/Salary do. Column E (the live formula) is still deliberately
    // excluded, same as before -- see the resort-vs-formula-column comment
    // below.
    var freshValues = existing.getRange(1, 1, existing.getLastRow(), 4).getValues();
    var dataRows = freshValues.slice(1);
    if (dataRows.length > 0) {
      dataRows.sort(function (rowA, rowB) {
        var keyA = scheduleSortKey_(employeesById[String(rowA[idCol])]);
        var keyB = scheduleSortKey_(employeesById[String(rowB[idCol])]);
        if (keyA[0] !== keyB[0]) return keyA[0] - keyB[0];
        if (keyA[1] !== keyB[1]) return keyA[1] - keyB[1];
        return String(rowA[idCol]).localeCompare(String(rowB[idCol]));
      });
      existing.getRange(2, 1, dataRows.length, 4).setValues(dataRows);
    }
    // Floor, not a fixed width -- auto-fit (new-sheet branch below) sizes
    // the column to whatever's typed in SO FAR, which is too narrow the
    // moment someone enters a salary with real cents (e.g. "19,599.30"
    // visually clipped) -- never shrinks a column an admin widened further
    // by hand.
    if (existing.getColumnWidth(3) < 100) existing.setColumnWidth(3, 100);
    if (existing.getColumnWidth(4) < 90) existing.setColumnWidth(4, 90);

    // "OT Eligible" header (column D) -- re-asserted every run same as the
    // other header text below, but this NEVER touches the per-row values
    // underneath it (see the blanks-only fill above) -- only row 1.
    if (existing.getRange(1, 4).getValue() !== 'OT Eligible') {
      existing.getRange(1, 4).setValue('OT Eligible');
    }
    existing.getRange(1, 4).setNote(OT_ELIGIBLE_HEADER_NOTE);

    // Column E, "OT per Quarter (Baht)" -- informational only, nothing
    // downstream reads it (getSalaryForMonth_ finds Salary by header NAME,
    // not position). A live FORMULA, not a static computed value, so it
    // keeps itself correct if an admin edits the Salary cell directly --
    // the sheet's normal correction method -- without needing to re-run
    // this command. Rebuilt across the WHOLE column every run, AFTER the
    // resort above (not before -- see that block's own comment for why
    // order matters here), so it only ever lands REAL live formulas on
    // whatever the final, just-resorted row order turns out to be, same
    // self-healing spirit as checkAndFixSalaryHeaders_ for a sheet built
    // before this column existed. Shifted from D to E by the "OT Eligible"
    // column inserted before it -- see this function's own top doc comment.
    if (existing.getRange(1, 5).getValue() !== 'OT per Quarter (Baht)') {
      existing.getRange(1, 5).setValue('OT per Quarter (Baht)');
    }
    // Header row styling (red fill, bold white text) -- cosmetic only, so
    // it's safe to reapply unconditionally on every run, same reasoning as
    // the dropdown/color/number-format refreshes elsewhere in this
    // function -- a Salary sheet built before this style existed picks it
    // up too, without needing a one-off migration pass.
    existing.getRange(1, 1, 1, 5).setBackground('#ff0000').setFontColor('#ffffff').setFontWeight('bold');
    if (existing.getLastRow() > 1) {
      var otQuarterFormulas = [];
      for (var r = 2; r <= existing.getLastRow(); r++) {
        otQuarterFormulas.push(['=IF(C' + r + '="","",ROUND(C' + r + '/640,2))']);
      }
      var otQuarterRange = existing.getRange(2, 5, otQuarterFormulas.length, 1);
      otQuarterRange.setFormulas(otQuarterFormulas);
      otQuarterRange.setNumberFormat('#,##0.00');
    }
    if (existing.getColumnWidth(5) < 140) existing.setColumnWidth(5, 140);
    return sheetName;
  }

  var header = ['EmployeeID', 'Name', 'Salary', 'OT Eligible', 'OT per Quarter (Baht)'];
  var rows = [header];
  employees.forEach(function (emp) { rows.push([emp.EmployeeID, emp.Name, seedSalary_(emp), true, '']); });

  // existingIsEmpty: reuse the already-created-but-blank tab from an
  // interrupted earlier run instead of insertSheet, which would otherwise
  // throw "A sheet with this name already exists" -- see existingIsEmpty's
  // own doc comment above for why this tab can exist yet be empty.
  var sheet = existingIsEmpty ? existing : ss.insertSheet(sheetName);
  sheet.getRange(1, 1, rows.length, 5).setValues(rows);
  sheet.getRange(1, 1, 1, 5).setBackground('#ff0000').setFontColor('#ffffff').setFontWeight('bold');
  sheet.getRange(1, 4).setNote(OT_ELIGIBLE_HEADER_NOTE);
  sheet.setFrozenRows(1);
  if (rows.length > 1) {
    sheet.getRange(2, 3, rows.length - 1, 1).setNumberFormat('#,##0.00');
    // Same live-formula approach as the existing-sheet branch above -- see
    // its own comment for why this is a formula, not a static value. Column
    // E, not D -- "OT Eligible" sits before it (see this function's own top
    // doc comment on why).
    var otQuarterFormulas = [];
    for (var r = 2; r < rows.length + 1; r++) {
      otQuarterFormulas.push(['=IF(C' + r + '="","",ROUND(C' + r + '/640,2))']);
    }
    var otQuarterRange = sheet.getRange(2, 5, otQuarterFormulas.length, 1);
    otQuarterRange.setFormulas(otQuarterFormulas);
    otQuarterRange.setNumberFormat('#,##0.00');
  }
  sheet.autoResizeColumns(1, 5);
  // Same floor as the existing-sheet branch above -- auto-fit alone sizes
  // the Salary column to whatever's already filled in (often blank, or
  // short whole-baht legacy values), too narrow for a real value with
  // cents typed in later.
  if (sheet.getColumnWidth(3) < 100) sheet.setColumnWidth(3, 100);
  if (sheet.getColumnWidth(4) < 90) sheet.setColumnWidth(4, 90);
  if (sheet.getColumnWidth(5) < 140) sheet.setColumnWidth(5, 140);
  return sheetName;
}

/** Tints Saturday (#cfe2f3) / Sunday (#f4cccc) day-columns, matching the admin's own coloring, across the given rows. */
function applyWeekendColors_(sheet, startRow, numRows, year, month, daysInMonth) {
  if (numRows <= 0) return;
  for (var d = 1; d <= daysInMonth; d++) {
    var dayOfWeek = new Date(year, month - 1, d).getDay(); // 0 = Sunday, 6 = Saturday
    var color = dayOfWeek === 6 ? '#cfe2f3' : dayOfWeek === 0 ? '#f4cccc' : null;
    if (color) {
      sheet.getRange(startRow, 2 + d, numRows, 1).setBackground(color);
    }
  }
}

/**
 * Live conditional-format rule for the day-columns, not a one-time paint
 * like applyWeekendColors_ -- so a cell picks up the light-orange treatment
 * the moment someone picks a Leave/Holiday shift from the dropdown, without
 * needing to re-run Create/Update Schedule + Salary Sheet afterward. Matches the
 * same "Leave" substring / "Holiday" exact-match rule the Kiosk app's My
 * Schedule calendar uses, so a new option (e.g. a future "Bereavement
 * Leave") is covered automatically the moment it's added to SHIFTS --
 * nothing here needs to change for it.
 */
function applyLeaveHolidayConditionalFormat_(sheet, startRow, numRows, daysInMonth) {
  if (numRows <= 0) return;
  var range = sheet.getRange(startRow, 3, numRows, daysInMonth);
  var anchor = range.getCell(1, 1).getA1Notation(); // top-left cell -- the formula below is relative to this, same as typing it directly into that cell

  // Drop any earlier rule scoped to this exact range first, so re-running
  // Create/Update Schedule + Salary Sheet doesn't pile up duplicate rules.
  var rangeA1 = range.getA1Notation();
  var rules = sheet.getConditionalFormatRules().filter(function (rule) {
    return !rule.getRanges().some(function (r) { return r.getA1Notation() === rangeA1; });
  });

  rules.push(
    SpreadsheetApp.newConditionalFormatRule()
      .whenFormulaSatisfied('=OR(REGEXMATCH(' + anchor + ', "Leave"), ' + anchor + '="Holiday")')
      .setBackground('#FFF3E0')
      .setRanges([range])
      .build()
  );
  sheet.setConditionalFormatRules(rules);
}

/** First "H:MM" found in a shift/event string, as minutes since midnight. Null for blank/Leave/Holiday/Half Day Annual Leave/anything unparseable. Same "first match = start" rule as isLate_. */
function getShiftStartMinutes_(shiftOrEvent) {
  var match = String(shiftOrEvent || '').match(/(\d{1,2}):(\d{2})/);
  if (!match) return null;
  return Number(match[1]) * 60 + Number(match[2]);
}

function minutesToHHMM_(totalMinutes) {
  var h = Math.floor(totalMinutes / 60);
  var m = totalMinutes % 60;
  return (h < 10 ? '0' + h : h) + ':' + (m < 10 ? '0' + m : m);
}

/**
 * Locates one employee's one day in "Schedule YYYY-MM" -- the sheet name,
 * the employee's row, and the day's column all resolved in one place, so
 * every reader/writer of a Schedule cell (getScheduledShift_ here,
 * writeScheduleShiftCell_ in Attendance.gs) agrees on exactly which cell
 * that means. Returns { sheet, values, rowIndex, dayCol } (rowIndex/dayCol
 * are indexes into `values`, both 0-based) or null if that month's sheet,
 * this employee's row, or this day's column doesn't exist.
 */
function findScheduleCell_(employeeId, date) {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var year = date.getFullYear();
  var month = date.getMonth() + 1;
  var sheetName = 'Schedule ' + year + '-' + (month < 10 ? '0' + month : String(month));
  var sheet = ss.getSheetByName(sheetName);
  if (!sheet) return null;

  var values = sheet.getDataRange().getValues();
  var headers = values[0];
  var idCol = headers.indexOf('EmployeeID');
  // Not headers.indexOf(date.getDate()) -- see resolveScheduleDayColumns_'s
  // own doc comment (Attendance.gs) for why that requires an exact type
  // match a manually-retyped header cell can silently fail.
  var dayCols = resolveScheduleDayColumns_(headers);
  var dayCol = dayCols.hasOwnProperty(date.getDate()) ? dayCols[date.getDate()] : -1;
  if (idCol === -1 || dayCol === -1) return null;

  for (var i = 1; i < values.length; i++) {
    if (String(values[i][idCol]) === String(employeeId)) {
      return { sheet: sheet, values: values, rowIndex: i, dayCol: dayCol };
    }
  }
  return null;
}

/** Returns the scheduled shift string for an employee on a given date, or '' if none is set. */
function getScheduledShift_(employeeId, date) {
  var loc = findScheduleCell_(employeeId, date);
  if (!loc) return '';
  return String(loc.values[loc.rowIndex][loc.dayCol] || '').trim();
}

function getAllEmployees_() {
  var sheet = getSheet_('Employees');
  var values = sheet.getDataRange().getValues();
  var headers = values[0];
  var list = [];
  for (var i = 1; i < values.length; i++) {
    var record = {};
    headers.forEach(function (h, c) { record[h] = values[i][c]; });
    list.push(record);
  }
  list.sort(function (a, b) { return String(a.Name).localeCompare(String(b.Name)); });
  return list;
}

/** Months of probation, and the last day of a start month that still counts as a full probation month. */
var PROBATION_MONTHS = 3;
var PROBATION_FULL_MONTH_CUTOFF_DAY = 15;

/**
 * Where a Thai employee stands on probation in one calendar month, off the
 * Employees sheet's FirstWorkingDay column (admin rule, 2026-12-15). Display only:
 * nothing reads this to gate OT, pay or anything else -- the per-month "OT
 * Eligible" cell on the Salary sheet is still the only lever that changes
 * money.
 *
 * The rule is by calendar month, not by days worked: a start on day 1-15
 * makes the start month probation month 1 even though only part of it was
 * worked; a start on day 16+ doesn't count that month at all, so month 1 is
 * the NEXT month. Probation is PROBATION_MONTHS counted months, and the
 * month right after the last one is the "passed" month. Examples (start ->
 * counted months -> passed): 1 Jan -> Jan-Mar -> Apr; 15 Jan -> Jan-Mar ->
 * Apr; 16 Jan -> Feb-Apr -> May.
 *
 * Returns {phase: 'probation', month: 1..3, of: 3}, {phase: 'passed'}, or
 * null for every other month (before the start, or long after passing) and
 * for anyone this doesn't apply to: not Thai (admin asked for Thai only for
 * now), or no FirstWorkingDay on file. Staff hired before 2026-12-15 had it
 * cleared when they activated (or never had it), which is exactly the "new
 * hires from now on" scope that was asked for -- they stay null rather than
 * being guessed from CreatedAt, which is the date the row was entered, not
 * the start date.
 *
 * A hand-typed DD/MM/YYYY text cell is accepted as well as a real date cell,
 * since this column is edited directly in the sheet like every other
 * correction here; a native `new Date("05/01/2026")` would silently read
 * that as May 1st (US order), so text goes through the strict parser first.
 */
function probationStatusForMonth_(emp, year, month) {
  if (emp.Department !== 'Thai') return null;
  var raw = emp.FirstWorkingDay;
  if (!raw) return null;
  var start = (typeof raw === 'string') ? (parseStrictDdMmYyyy_(raw) || new Date(raw)) : new Date(raw);
  if (isNaN(start.getTime())) return null;

  var firstCountedMonth = start.getFullYear() * 12 + start.getMonth() +
    (start.getDate() <= PROBATION_FULL_MONTH_CUTOFF_DAY ? 0 : 1);
  var offset = (Number(year) * 12 + Number(month) - 1) - firstCountedMonth;
  if (offset >= 0 && offset < PROBATION_MONTHS) return { phase: 'probation', month: offset + 1, of: PROBATION_MONTHS };
  if (offset === PROBATION_MONTHS) return { phase: 'passed' };
  return null;
}

/**
 * "FirstName Surname" off the Employees sheet's own FirstName/Surname
 * columns (added 2026-12-04), or '' when neither is filled in. Kept separate
 * from `Name` on purpose: `Name` is the short nickname everything else keys
 * off (Kiosk greeting, admin menu lookups, Dashboard deep links, sort
 * order), so the legal full name is purely an extra display line, never a
 * replacement -- an employee nobody has typed a full name for yet just shows
 * the nickname alone, exactly as before. Those two columns are appended
 * after ExtraShift and deliberately NOT in CANONICAL_HEADERS (same reasoning
 * as ExtraShift/FirstWorkingDay -- that list drives a position-based header
 * repair), and getAllEmployees_/findEmployee map every header by name, so a
 * sheet that doesn't have the columns at all just reads undefined here.
 */
function employeeFullName_(emp) {
  return [emp.FirstName, emp.Surname]
    .map(function (part) { return part === undefined || part === null ? '' : String(part).trim(); })
    .filter(function (part) { return part !== ''; })
    .join(' ');
}

/** Returns { [employeeId]: { [dayOfMonth]: { timeIn, timeOut, shift, late, otMinutes, otQuarters } } } for the given month. */
/** Full-history scan -- fine for Report/Recompute, which run from the menu with minutes of budget and need to reach arbitrary past months. See getRecentMonthLogsByEmployee_ for the Kiosk's bounded-cost equivalent. */
function getMonthLogsByEmployee_(year, month) {
  var sheet = getSheet_('AttendanceLog');
  var values = sheet.getDataRange().getValues();
  return aggregateMonthLogs_(values, year, month);
}

// My Schedule on the Kiosk only ever asks for the CURRENT month (see
// handleKioskMyAttendance_), so unlike getMonthLogsByEmployee_ this reads
// only a bounded recent tail instead of the whole AttendanceLog history --
// keeps My Schedule fast no matter how many months of history pile up,
// instead of slowly regressing the same way Recompute Late/OT and friends
// once did. Sized generously past one month's worth of activity for the
// whole staff (including backdated entries, which land at the bottom
// regardless of which date they're actually for -- see
// recordBackdatedAttendance_ -- so they're always within this tail too).
var MONTHLY_LOG_TAIL_ROWS = 8000;

function getRecentMonthLogsByEmployee_(year, month) {
  var sheet = getSheet_('AttendanceLog');
  var lastRow = sheet.getLastRow();
  var lastCol = sheet.getLastColumn();
  if (lastRow < 2) return {};

  var headerRow = sheet.getRange(1, 1, 1, lastCol).getValues()[0];
  var startRow = Math.max(2, lastRow - MONTHLY_LOG_TAIL_ROWS + 1);
  var dataRows = sheet.getRange(startRow, 1, lastRow - startRow + 1, lastCol).getValues();
  return aggregateMonthLogs_([headerRow].concat(dataRows), year, month);
}

/** Shared by getMonthLogsByEmployee_ and getRecentMonthLogsByEmployee_ -- values[0] must be the header row. */
function aggregateMonthLogs_(values, year, month) {
  var headers = values[0];
  var tsCol = headers.indexOf('Timestamp');
  var idCol = headers.indexOf('EmployeeID');
  var typeCol = headers.indexOf('Type');
  var shiftCol = headers.indexOf('Shift');
  var lateCol = headers.indexOf('Late');
  var otMinutesCol = headers.indexOf('OTMinutes');
  var otQuartersCol = headers.indexOf('OTQuarters');

  var result = {};
  // Break events (BREAK_START/BREAK_END) collected per EMPLOYEE (not per
  // employee+day) here and paired into breakMinutes AFTER the main loop
  // below -- unlike IN/OUT (which only ever need the earliest/latest row),
  // a break TOTAL needs every event in chronological order to pair
  // correctly, and rows aren't guaranteed to arrive in that order from a
  // plain sheet scan. Deliberately NOT bucketed by day up front: a break
  // that starts before midnight and ends after it (BREAK_START 23:50,
  // BREAK_END 00:10) would otherwise land in two different day buckets and
  // never find its match in either one, silently vanishing from both days'
  // totals. Pairing per-employee across the whole month first, then
  // attributing each completed pair to the day it STARTED (see below),
  // avoids that.
  var breakEventsByEmployee = {};

  for (var i = 1; i < values.length; i++) {
    var ts = new Date(values[i][tsCol]);
    if (ts.getFullYear() !== year || ts.getMonth() + 1 !== month) continue;

    var employeeId = String(values[i][idCol]);
    var type = values[i][typeCol];
    var day = ts.getDate();

    if (!result[employeeId]) result[employeeId] = {};
    if (!result[employeeId][day]) {
      result[employeeId][day] = { timeIn: null, timeOut: null, shift: '', late: false, otMinutes: 0, otQuarters: 0, breakMinutes: 0 };
    }

    if (type === 'IN') {
      if (!result[employeeId][day].timeIn || ts < result[employeeId][day].timeIn) {
        result[employeeId][day].timeIn = ts;
        result[employeeId][day].shift = shiftCol !== -1 ? String(values[i][shiftCol] || '') : '';
        result[employeeId][day].late = lateCol !== -1 ? isTrue_(values[i][lateCol]) : false;
      }
    } else if (type === 'OUT') {
      if (!result[employeeId][day].timeOut || ts > result[employeeId][day].timeOut) {
        result[employeeId][day].timeOut = ts;
        result[employeeId][day].otMinutes = otMinutesCol !== -1 ? Number(values[i][otMinutesCol]) || 0 : 0;
        result[employeeId][day].otQuarters = otQuartersCol !== -1 ? Number(values[i][otQuartersCol]) || 0 : 0;
      }
    } else if (type === 'BREAK_START' || type === 'BREAK_END') {
      if (!breakEventsByEmployee[employeeId]) breakEventsByEmployee[employeeId] = [];
      breakEventsByEmployee[employeeId].push({ ts: ts, type: type });
    }
  }

  // Pair each employee's break events chronologically across the whole
  // month -- same rule sumCompletedBreakMinutesToday_ (Attendance.gs) uses
  // for "today": sum every COMPLETE BREAK_START->BREAK_END pair; an
  // unmatched trailing BREAK_START (a forgotten Back from Break) contributes
  // nothing. Each completed pair's minutes are added to the day the
  // BREAK_START happened (not BREAK_END -- matters only for the rare
  // midnight-crossing case, and attributing to the start is the more
  // intuitive "which day was this break part of" answer).
  Object.keys(breakEventsByEmployee).forEach(function (employeeId) {
    var events = breakEventsByEmployee[employeeId];
    events.sort(function (a, b) { return a.ts.getTime() - b.ts.getTime(); });
    var openStart = null;
    for (var e = 0; e < events.length; e++) {
      if (events[e].type === 'BREAK_START') {
        openStart = events[e].ts;
      } else if (openStart) {
        var minutes = Math.round((events[e].ts.getTime() - openStart.getTime()) / 60000);
        var startDay = openStart.getDate();
        if (!result[employeeId]) result[employeeId] = {};
        if (!result[employeeId][startDay]) {
          result[employeeId][startDay] = { timeIn: null, timeOut: null, shift: '', late: false, otMinutes: 0, otQuarters: 0, breakMinutes: 0 };
        }
        result[employeeId][startDay].breakMinutes += minutes;
        openStart = null;
      }
    }
  });

  return result;
}

/**
 * Row order of the Dashboard's Monthly table: Phrom Phong before Thonglor,
 * Japanese before Thai within each branch, then EmployeeID ascending. The
 * same branch-then-department convention the Schedule sheet's own row order
 * already follows (see BRANCHES, Attendance.gs). Depends only on who the
 * employee is -- never on that month's numbers -- so the order is the same
 * every month. A blank or unrecognized Branch sorts after both real
 * branches instead of being mistaken for one of them, and any department
 * other than Japanese counts as Thai.
 */
function compareDashboardSummaryEmployees_(a, b) {
  var branchRank = function (emp) {
    var i = BRANCHES.indexOf(emp.Branch);
    return i === -1 ? BRANCHES.length : i;
  };
  var branchA = branchRank(a), branchB = branchRank(b);
  if (branchA !== branchB) return branchA - branchB;

  var deptA = a.Department === 'Japanese' ? 0 : 1;
  var deptB = b.Department === 'Japanese' ? 0 : 1;
  if (deptA !== deptB) return deptA - deptB;

  return String(a.EmployeeID).localeCompare(String(b.EmployeeID));
}

/**
 * Same per-employee totals as the Summary sheet
 * (writeMonthlySummaryData_ / writeYearlySummaryData_), but returned as
 * plain data instead of written into sheet cells -- backs the web
 * Dashboard's dashboardSummary action (see handleDashboardSummary_).
 * `month` is either a number 1-12 for one calendar month, or the string
 * 'All' for the whole fiscal year starting in `year` (see
 * FISCAL_YEAR_START_MONTH) -- same two modes the Summary sheet's Month
 * dropdown offers.
 */
function getDashboardSummaryData_(year, month) {
  var isAllMonths = String(month).trim().toLowerCase() === 'all';

  // Read once and reuse -- this function needs the full employee list at
  // several points below (totals, leave counts, the final Active-or-has-data
  // filter), no need to re-read the Employees sheet each time.
  var allEmployees = getAllEmployees_();

  var totalsByEmployee, leaveCountsByEmployee, leaveDetailByEmployee;
  // Same two Allowances.gs readers the Summary sheet uses for its own
  // "Special Allowance (Baht)" column (writeYearlySummaryData_/
  // writeMonthlySummaryData_, both above) -- one read of the whole
  // Allowances sheet covers every employee, not a per-employee lookup.
  var allowancesByEmployee, allowanceEntriesByEmployee;
  // Salary lookups for OT Pay below -- see computeOtPay_'s (Report.gs) and
  // getEffectiveYearTotals_'s (HistoricalSummary.gs) own doc comments for
  // why this reads the month-specific
  // "Salary YYYY-MM" sheet(s) instead of the Employees sheet's Salary
  // column. fiscalMonths/salaryCache are only used in the isAllMonths
  // branch (one Salary-sheet read per fiscal month, not per employee);
  // salaryByEmployee is only used in the single-month branch.
  var fiscalMonths, salaryCache, salaryByEmployee;
  // Both branches: one Historical Summary read per relevant calendar month,
  // not per employee -- getEffectiveMonthTotals_/getEffectiveYearTotals_
  // (HistoricalSummary.gs) use this to fall back to a backfilled record for
  // an employee with no real data that month.
  var historicalByEmployee, historicalByMonth, monthsWithRealData;
  // Same per-fiscal-month/per-month "OT Eligible" source as the Summary
  // sheet (writeMonthlySummaryData_/writeYearlySummaryData_) -- see
  // getEffectiveMonthTotals_'s own doc comment for how a FALSE here zeroes
  // this employee's OT for that period.
  var otEligibilityByEmployee, otEligibilityCache;
  if (isAllMonths) {
    var logSheet = getSheet_('AttendanceLog');
    var aggregated = aggregateYearSummary_(logSheet.getDataRange().getValues(), year);
    totalsByEmployee = aggregated.totals;
    monthsWithRealData = aggregated.monthsWithRealData;
    // Combined counts+detail pass (leaveCountsAndDetailForYear_ above) --
    // the Leave pill popup needs the detail half too, and splitting it into
    // a second call would mean reading all 12 "Schedule YYYY-MM" sheets
    // twice for every "All (fiscal year)" Dashboard load.
    var leaveYearResult = leaveCountsAndDetailForYear_(year, monthsWithRealData);
    leaveCountsByEmployee = leaveYearResult.counts;
    leaveDetailByEmployee = leaveYearResult.detail;
    // unpaidByMonth (per-fiscal-month Unpaid Leave day counts) -- fed into
    // getEffectiveYearTotals_ below so the "All" view's Unpaid Leave
    // Deduction prices each fiscal month against that month's own Salary
    // sheet, same mid-year-raise correctness OT Pay already gets.
    var unpaidByMonth = leaveYearResult.unpaidByMonth;
    // getAllowanceEntriesForYear_ (not aggregateSpecialAllowancesForYear_)
    // -- this function needs the itemized entries, for the Allowance
    // column's hover tooltip below, not just the totals that function
    // returns; the per-employee loop further down sums each employee's own
    // entries itself (sumRoundedAllowances_), so there's no separate totals
    // map to keep in sync with this one.
    allowanceEntriesByEmployee = getAllowanceEntriesForYear_(year);
    fiscalMonths = getFiscalMonths_(year);
    salaryCache = {};
    historicalByMonth = {};
    otEligibilityCache = {};
    fiscalMonths.forEach(function (fm) {
      salaryCache[fm.calYear + '-' + fm.calMonth] = getSalaryForMonth_(fm.calYear, fm.calMonth);
      historicalByMonth[fm.calYear + '-' + fm.calMonth] = getHistoricalSummaryForMonth_(fm.calYear, fm.calMonth);
      otEligibilityCache[fm.calYear + '-' + fm.calMonth] = getOtEligibilityForMonth_(fm.calYear, fm.calMonth);
    });
  } else {
    var logsByEmployee = getMonthLogsByEmployee_(year, month);
    var scheduledShiftsForMonth = getScheduledShiftsForMonth_(year, month);
    var daysInMonth = new Date(year, month, 0).getDate();
    salaryByEmployee = getSalaryForMonth_(year, month);
    historicalByEmployee = getHistoricalSummaryForMonth_(year, month);
    otEligibilityByEmployee = getOtEligibilityForMonth_(year, month);
    totalsByEmployee = {};
    leaveCountsByEmployee = {};
    leaveDetailByEmployee = {};
    // Every employee, not just Object.keys(logsByEmployee) -- someone whose
    // only activity this month was an Event day nobody happened to clock
    // (see sumMonthTotals_), or whose only record this month is a
    // Historical Summary row, would otherwise never get an entry at all.
    // Only keep a real (non-all-zero, or Historical-sourced) entry, though
    // -- an inactive employee with truly nothing this month must stay
    // excluded by the "Active OR has data" filter just below, same as
    // before.
    allEmployees.forEach(function (emp) {
      var dayLogs = logsByEmployee[emp.EmployeeID] || {};
      // Stored for EVERY employee (not just those with non-zero numbers) --
      // this object now carries otPay/leaveCounts too (getEffectiveMonthTotals_,
      // HistoricalSummary.gs), and an employee eligible for OT Pay = '' vs 0
      // needs that distinction preserved even when every count is zero.
      // "Does this employee have data this month" is tracked separately,
      // just below, for the visibility filter further down.
      totalsByEmployee[emp.EmployeeID] = getEffectiveMonthTotals_(emp, dayLogs, scheduledShiftsForMonth[emp.EmployeeID], daysInMonth, salaryByEmployee[emp.EmployeeID], scheduledShiftsForMonth, historicalByEmployee, otEligibilityByEmployee[emp.EmployeeID] !== false);
      var totals = totalsByEmployee[emp.EmployeeID];
      leaveCountsByEmployee[emp.EmployeeID] = totals.leaveCounts;
      // month/year stamped onto every entry (even though they're constant
      // here, unlike the isAllMonths branch) so the Dashboard's Leave popup
      // can format a date the same way regardless of which branch produced
      // this employee's data, with no isAllMonths branching on that side.
      // Historical Summary has no day-level detail, so a backfilled
      // employee's leaveDetail here stays empty even though their leave
      // counts above are non-zero -- same "total only, no per-day list"
      // limitation leaveCountsAndDetailForYear_'s own Historical fallback
      // has for the yearly path.
      leaveDetailByEmployee[emp.EmployeeID] = leaveDetailForEmployee_(scheduledShiftsForMonth, emp.EmployeeID).map(function (d) {
        return { day: d.day, type: d.type, half: d.half, month: month, year: year };
      });
    });
    allowancesByEmployee = getAllowancesForMonth_(year, month);
  }

  // Same "Active, or has data this period" rule as the Summary sheet
  // (writeYearlySummaryData_), PLUS a Dashboard-only exclusion the Summary
  // sheet deliberately does not have (see isDashboardExcludedEmployee_) PLUS
  // "or has a Special Allowance entry this period" -- same reasoning as the
  // identical addition to writeMonthlySummaryData_/writeYearlySummaryData_:
  // a deactivated employee given one final backdated allowance must still
  // show up here, not just on the Summary sheet.
  var employees = allEmployees.filter(function (emp) {
    // `in` on both sides -- same presence check either way, rather than `in`
    // on one map and `!!` on the other. A real allowance total can
    // legitimately round to exactly 0 (entries that net out, a
    // manually-zeroed correction row), and `!!0` would wrongly drop that
    // employee despite real Allowances-sheet rows existing for them (same
    // fix as writeYearlySummaryData_'s identical filter, Report.gs above)
    // -- `in` avoids relying on each map's storage shape to know whether
    // this check is safe. allowanceEntriesByEmployee only ever gets a key
    // when getAllowanceEntriesForYear_ found at least one real row for that
    // employee (same guarantee allowanceTotalsByEmployee used to carry),
    // so checking presence on the entries map itself is exactly equivalent
    // -- without needing a separate totals map just for this check.
    var hasAllowance = isAllMonths ? (emp.EmployeeID in allowanceEntriesByEmployee) : (emp.EmployeeID in allowancesByEmployee);
    // "Has data" -- totalsByEmployee now stores an entry for EVERY employee
    // in the monthly branch (see the loop above), so presence alone no
    // longer signals real activity there; check the actual numbers instead.
    // The yearly branch's totalsByEmployee (aggregateYearSummary_'s raw
    // per-employee result) is still only ever present for someone with real
    // activity, so `!!` still works for that half -- PLUS a Historical
    // Summary row in any fiscal month, same reasoning writeYearlySummaryData_'s
    // identical filter already follows.
    var t = totalsByEmployee[emp.EmployeeID];
    var hasData = isAllMonths
      ? (!!t || fiscalMonths.some(function (fm) { return !!(historicalByMonth[fm.calYear + '-' + fm.calMonth] || {})[emp.EmployeeID]; }))
      : !!(t && (t.daysWorked || t.lateCount || t.overCount || t.otMinutesTotal || t.otQuartersTotal || (emp.EmployeeID in historicalByEmployee)));
    return (isTrue_(emp.Active) || hasData || hasAllowance) && !isDashboardExcludedEmployee_(emp);
  });

  // Fixed order, identical every month and for "All" (admin request,
  // 2026-12-15) -- see compareDashboardSummaryEmployees_. Deliberately NOT
  // reportSortGroup_/reportSortGroupFromTotal_ (still what the Summary
  // sheet, the Report tab and the PDFs use): those float a Thai employee who
  // had OT above the other Thai staff, so one person's row jumped around
  // from month to month on this page.
  employees = employees.slice().sort(compareDashboardSummaryEmployees_);

  var zeroLeaveCounts = {};
  LEAVE_COUNT_TYPES.forEach(function (t) { zeroLeaveCounts[t] = 0; });

  return employees.map(function (emp) {
    // getEffectiveYearTotals_/getEffectiveMonthTotals_ (HistoricalSummary.gs)
    // -- real numbers for a period this employee has real data in, their
    // Historical Summary row otherwise; see those functions' own doc
    // comments for the full precedence rule. The monthly branch's
    // totalsByEmployee already holds this shape directly (computed once per
    // employee in the loop above, including for an employee with nothing on
    // file -- getEffectiveMonthTotals_ never returns undefined).
    var totals = isAllMonths
      ? getEffectiveYearTotals_(emp, fiscalMonths, totalsByEmployee[emp.EmployeeID], monthsWithRealData, salaryCache, historicalByMonth, otEligibilityCache, unpaidByMonth[emp.EmployeeID] || {})
      : totalsByEmployee[emp.EmployeeID];
    var leaveCounts = leaveCountsByEmployee[emp.EmployeeID] || zeroLeaveCounts;
    var otPay = totals.otPay;
    // One source list feeds both the total and its itemized breakdown below
    // -- so they can never read from two different maps and drift apart
    // (a prior version picked the total from a separately-summed map and
    // the detail from this same entries map via two copies of this same
    // isAllMonths ternary).
    var allowanceEntries = isAllMonths
      ? (allowanceEntriesByEmployee[emp.EmployeeID] || [])
      : (allowancesByEmployee[emp.EmployeeID] || []);
    // Independent of otPay/computeOtPay_ above -- by design, so this figure
    // can never get folded into or confused with OT pay (same separation
    // writeMonthlySummaryData_/writeYearlySummaryData_ keep on the Summary
    // sheet). Unlike otPay there's no "not eligible" concept here -- no
    // entries this period just means 0, never null. sumRoundedAllowances_
    // (Allowances.gs) owns the "round each entry, then sum" rule in exactly
    // one place -- same helper writeMonthlySummaryData_ uses -- so this
    // figure can never disagree by a cent with what the Summary sheet shows
    // for the same employee/period.
    var specialAllowance = sumRoundedAllowances_(allowanceEntries);
    // Itemized breakdown behind the Dashboard's Allowance column hover
    // tooltip -- each entry rounded the same way sumRoundedAllowances_
    // rounds it before summing, so the itemized lines always add up to
    // exactly the pill total shown above them, never off by a cent. The
    // yearly path's entries (getAllowanceEntriesForYear_) carry `month`
    // (several months' worth can be grouped under one employee here) --
    // kept as its own local map rather than roundedAllowanceDetail_
    // (Allowances.gs) below, since that shared helper's {label, amount}
    // shape has nowhere to put it -- while the monthly path's
    // (getAllowancesForMonth_) doesn't need it at all -- already scoped to
    // the one selected month, so including it would be redundant on every
    // single line -- and so reuses that shared helper directly.
    var specialAllowanceDetail = isAllMonths
      ? allowanceEntries.map(function (a) { return { label: a.label, amount: round2_(a.amount), month: a.month }; })
      : roundedAllowanceDetail_(allowanceEntries);
    // Sorted into FISCAL-year order (readAllowanceRows_ -- Allowances.gs --
    // otherwise preserves plain sheet-row order, i.e. whenever each entry
    // happened to be typed in) -- only meaningful in the "All" yearly view,
    // where one employee's tooltip can span several months; a late,
    // backdated entry added to the sheet out of order must still list
    // chronologically. Plain `a.month - b.month` would sort by calendar
    // month instead (Jan before Apr), wrong for a fiscal year that starts
    // in April (FISCAL_YEAR_START_MONTH above) -- same remap
    // writeYearlyReportData_ uses (monthIndex0 = (FISCAL_YEAR_START_MONTH +
    // i) % 12) to walk a fiscal year's months in order, inverted here to
    // rank a calendar month (1-12) by its position within the fiscal year.
    // Leave-detail counterpart of specialAllowanceDetail just above -- same
    // "not present at all means nothing this period" default as
    // zeroLeaveCounts (leaveDetailByEmployee only ever gets a key when at
    // least one leave day was found, leaveDetailForEmployee_/
    // leaveCountsAndDetailForYear_ above).
    var leaveDetail = leaveDetailByEmployee[emp.EmployeeID] || [];
    // Late/Over per-day detail behind the Dashboard's Late/Over popups --
    // Monthly-only by design (scope confirmed with the user 2026-11-24): the
    // yearly "All" branch's totals come from getEffectiveYearTotals_, which
    // never populates lateDays/overDays, so totals.lateDays is simply
    // undefined there and these fall back to an empty list rather than a
    // crash. Extending this to the yearly view later would mean threading
    // the same per-day collection through aggregateYearSummary_'s own
    // day-by-day loop (Report.gs) the same way sumMonthTotals_ already does.
    var lateDetail = (totals.lateDays || []).map(function (d) {
      return { day: d.day, month: month, year: year, timeIn: d.timeIn, shiftStart: d.shiftStart, lateMinutes: d.lateMinutes };
    });
    var overDetail = (totals.overDays || []).map(function (d) { return { day: d.day, breakMinutes: d.breakMinutes, month: month, year: year }; });
    if (isAllMonths) {
      var fiscalRank = function (month) { return (month - 1 - FISCAL_YEAR_START_MONTH + 12) % 12; };
      specialAllowanceDetail.sort(function (a, b) { return fiscalRank(a.month) - fiscalRank(b.month); });
      // Sort by fiscal-month order first (same reasoning as specialAllowanceDetail
      // above), then by day within that month, so the popup reads as one
      // chronological list across the whole fiscal year.
      leaveDetail = leaveDetail.slice().sort(function (a, b) {
        var rankDiff = fiscalRank(a.month) - fiscalRank(b.month);
        return rankDiff !== 0 ? rankDiff : a.day - b.day;
      });
    }
    return {
      employeeId: emp.EmployeeID,
      name: emp.Name,
      fullName: employeeFullName_(emp),
      department: emp.Department,
      branch: emp.Branch || '', // 'PP'/'TL' -- see BRANCHES in Attendance.gs; the Dashboard maps these to Phrom Phong/Thonglor for display
      // Single month only -- a fiscal-year row spans months with different
      // statuses, so there is no one honest value to show on it.
      probation: isAllMonths ? null : probationStatusForMonth_(emp, year, month),
      daysWorked: totals.daysWorked,
      lateCount: totals.lateCount,
      lateDetail: lateDetail,
      overCount: totals.overCount,
      overDetail: overDetail,
      otMinutes: totals.otMinutesTotal,
      otQuarters: totals.otQuartersTotal,
      otPay: otPay === '' ? null : otPay, // null = not eligible (e.g. Thai staff with no Salary on file), not zero
      specialAllowance: specialAllowance,
      specialAllowanceDetail: specialAllowanceDetail,
      // null = not eligible (no Salary on file this month, or a Japanese
      // employee -- see computeUnpaidLeaveDeduction_, Report.gs, for why
      // Japanese is unconditionally '' until its own formula is decided),
      // not zero -- same convention as otPay just above.
      unpaidLeaveDeduction: totals.unpaidLeaveDeduction === '' ? null : totals.unpaidLeaveDeduction,
      leave: {
        annual: leaveCounts['Annual Leave'],
        sick: leaveCounts['Sick Leave'],
        paidSpecial: leaveCounts['Paid Special Leave'],
        substitutional: leaveCounts['Substitutional Leave'],
        unpaid: leaveCounts['Unpaid Leave'],
        maternity: leaveCounts['Maternity Leave']
      },
      leaveDetail: leaveDetail
    };
  });
}

/**
 * Shared by every Web Dashboard data endpoint. Three ways in: a real admin
 * sessionToken (existing "Admin Sign In" flow -- same pairing system the
 * app uses), the full shared viewer password (DASHBOARD_VIEWER_PASSWORD,
 * always accepted, every endpoint), or -- only when the caller explicitly
 * opts in via opts.allowDailyOnly -- the narrower daily.html-only password
 * (DASHBOARD_VIEWER_PASSWORD_DAILY, see checkDailyViewerPassword_). Both
 * passwords live only in Script Properties (Project Settings > Script
 * Properties) -- the admin sets/changes them there directly, no code change
 * or redeploy needed, and neither is ever visible in this source. Blank/
 * unset means that path is simply never satisfied, so leaving one unset is
 * the same as disabling it entirely -- Admin Sign In still works either
 * way. Returns { ok: true } or { ok: false, response: <fail_() result to
 * return as-is> }.
 */
function requireDashboardAccess_(params, opts) {
  if (!checkApiKey_(params.apiKey)) return { ok: false, response: fail_('unauthorized', 'Invalid API key') };

  if (checkViewerPassword_(params.viewerPassword)) return { ok: true };
  if (opts && opts.allowDailyOnly && checkDailyViewerPassword_(params.viewerPassword)) return { ok: true };

  var admin = requireAdmin_(params.sessionToken);
  if (!admin.ok) return { ok: false, response: admin.response };
  return { ok: true };
}

/**
 * Web Dashboard's monthly data endpoint (doGet -> dashboardSummary). Gated
 * the same way the in-app Admin screen is -- a real admin sessionToken from
 * the pairing flow (handlePair_), not a new auth scheme -- so a browser
 * "logs in" with the exact same username + one-time setup code an admin
 * device pairing uses, and an admin can issue one for the Dashboard the
 * same way they'd issue one for a lost phone (Admin screen's "Lost
 * Device / New Setup Code", or issueSetupCodeForLockedOutEmployee).
 */
function handleDashboardSummary_(params) {
  var access = requireDashboardAccess_(params);
  if (!access.ok) return access.response;

  if (!params.year || !params.month) return fail_('bad_request', 'year and month are required');

  var year = Number(params.year);
  var isAllMonths = String(params.month).trim().toLowerCase() === 'all';
  if (!year) return fail_('bad_request', 'year must be a number');
  if (!isAllMonths) {
    var monthCheck = Number(params.month);
    if (!monthCheck || monthCheck < 1 || monthCheck > 12) return fail_('bad_request', 'month must be 1-12 or "All"');
  }

  var month = isAllMonths ? 'All' : Number(params.month);
  var employees = getDashboardSummaryData_(year, month);
  return ok_({ year: year, month: month, employees: employees });
}

/**
 * Backs the Web Dashboard's "OT / Special" calendar tab -- one column per
 * day of the month, one row per employee, each cell either 'OT' (real OT
 * that day), 'SP' (an Event or Special day), or absent (ordinary day, no
 * flag). Every piece of this already exists for other views -- this
 * function just re-derives the SAME per-day classification
 * sumMonthTotals_ (above) already applies when summing a month's OT total,
 * instead of summing it into one number: walks every day 1..daysInMonth
 * and keeps the per-day verdict instead of accumulating it away.
 *
 * Employee filter and sort order deliberately match
 * getDashboardSummaryData_'s monthly path exactly (same "Active, or has
 * real data this month" rule via isDashboardExcludedEmployee_, same
 * reportSortGroup_ branch/department ordering) -- so this tab's roster
 * reads consistently with Monthly's, not a second independently-drifting
 * definition of "who shows up in this report."
 *
 * `days` is sparse (only days with an 'OT' or 'SP' verdict are present at
 * all) rather than a dense day->'' map -- same lean-payload convention
 * specialAllowanceDetail already uses -- an ordinary un-flagged day is the
 * overwhelming majority of cells in any real month, so this keeps the
 * response small without the client needing to do anything but treat a
 * missing key as blank.
 *
 * Also returns `holidayDays`, a flat array of day numbers where the whole
 * company is closed (a strict majority of active employees' Schedule
 * cells that day read exactly 'Holiday' -- see the majority-threshold
 * comment inline below for why "any one" isn't enough) -- a day-level
 * fact the client uses to tint that column, kept separate from any one
 * employee's per-day 'OT'/'SP' verdict above.
 */
function getDashboardCalendarData_(year, month) {
  var allEmployees = getAllEmployees_();
  var dayLogsByEmployee = getMonthLogsByEmployee_(year, month);
  var scheduledShiftsForMonth = getScheduledShiftsForMonth_(year, month);
  var daysInMonth = new Date(year, month, 0).getDate();

  // Same roster as getDashboardSummaryData_'s monthly path (Report.gs
  // above), term for term -- a deactivated employee who should still show
  // up on the Monthly tab (any real totals this month, OR a one-off
  // Special Allowance entry with no AttendanceLog activity at all) must
  // still show up here too, or this tab's roster would silently disagree
  // with Monthly's for the exact same month. sumMonthTotals_ itself is not
  // otherwise needed here (OT/SP verdicts are derived per day below, not
  // from its summed totals) -- it's only computed for this presence check.
  var allowancesByEmployee = getAllowancesForMonth_(year, month);
  var employees = allEmployees.filter(function (emp) {
    var dayLogs = dayLogsByEmployee[emp.EmployeeID] || {};
    var totals = sumMonthTotals_(dayLogs, scheduledShiftsForMonth[emp.EmployeeID], daysInMonth);
    var hasTotals = totals.daysWorked || totals.lateCount || totals.overCount || totals.otMinutesTotal || totals.otQuartersTotal;
    var hasAllowance = emp.EmployeeID in allowancesByEmployee;
    return (isTrue_(emp.Active) || hasTotals || hasAllowance) && !isDashboardExcludedEmployee_(emp);
  });
  employees = employees.slice().sort(function (a, b) {
    var groupA = reportSortGroup_(a, dayLogsByEmployee[a.EmployeeID]);
    var groupB = reportSortGroup_(b, dayLogsByEmployee[b.EmployeeID]);
    if (groupA !== groupB) return groupA - groupB;
    return String(a.EmployeeID).localeCompare(String(b.EmployeeID));
  });

  var calendarRows = employees.map(function (emp) {
    var dayLogs = dayLogsByEmployee[emp.EmployeeID] || {};
    var shiftsForEmployee = scheduledShiftsForMonth[emp.EmployeeID] || {};
    var days = {};
    for (var day = 1; day <= daysInMonth; day++) {
      var scheduledShift = shiftsForEmployee[day] || '';
      // isNoLateNoOtShift_ checked FIRST, same priority sumMonthTotals_
      // itself gives it -- an Event/Special day never shows 'OT' even if a
      // stale otMinutes/otQuarters value happens to sit on that day's log
      // entry (e.g. from before a retroactive shift-type correction), same
      // "the shift type always wins" rule every other OT view in this
      // codebase already follows.
      if (isNoLateNoOtShift_(scheduledShift)) {
        days[day] = 'SP';
      } else {
        var entry = dayLogs[day];
        if (entry && (entry.otMinutes > 0 || entry.otQuarters > 0)) days[day] = 'OT';
      }
    }
    return {
      employeeId: emp.EmployeeID,
      name: emp.Name,
      fullName: employeeFullName_(emp),
      department: emp.Department,
      branch: emp.Branch || '',
      days: days
    };
  });

  // A company-wide Holiday (whole branch/office closed, as opposed to one
  // person's own Leave) is entered as the exact string 'Holiday' on each
  // employee's Schedule row for that day -- same exact-match convention
  // applyLeaveHolidayConditionalFormat_ (above) already relies on. There is
  // no admin tool that writes 'Holiday' atomically across every row at
  // once (it's typed in per-cell), so a STRICT MAJORITY of active
  // employees reading 'Holiday' that day is required here, not just one --
  // a single stray/stale 'Holiday' cell (a terminated employee's old row,
  // a typo) must not tint the whole column for everyone, only a day that's
  // genuinely a company-wide closure for (almost) everyone should.
  // Same isDashboardExcludedEmployee_ filter as the roster above (not just
  // Active) -- an excluded admin/test account's Schedule row is never
  // maintained, so counting it in the denominator without it ever being
  // able to contribute 'Holiday' would silently drag the threshold out of
  // reach on a small branch.
  var activeEmployees = allEmployees.filter(function (emp) { return isTrue_(emp.Active) && !isDashboardExcludedEmployee_(emp); });
  var holidayDays = [];
  if (activeEmployees.length > 0) {
    for (var holidayDay = 1; holidayDay <= daysInMonth; holidayDay++) {
      var holidayCount = activeEmployees.reduce(function (count, emp) {
        var shifts = scheduledShiftsForMonth[emp.EmployeeID];
        return count + (shifts && shifts[holidayDay] === 'Holiday' ? 1 : 0);
      }, 0);
      if (holidayCount > activeEmployees.length / 2) holidayDays.push(holidayDay);
    }
  }

  // daysInMonth returned alongside employees (rather than the caller
  // re-deriving `new Date(year, month, 0).getDate()` a second time) so the
  // two can never disagree -- handleDashboardCalendar_ needs this same
  // number for the response's top-level field.
  return { daysInMonth: daysInMonth, employees: calendarRows, holidayDays: holidayDays };
}

/**
 * Web Dashboard's calendar-tab endpoint (doGet -> dashboardCalendar). Same
 * auth as handleDashboardSummary_. Deliberately does NOT accept month="All"
 * the way handleDashboardSummary_ does -- a fiscal year's worth of day
 * columns (~365) would be a table nobody can actually read, and this tab's
 * whole point is a single month's day-by-day grid, so the "All" option is
 * simply out of scope here rather than silently producing something
 * unusable.
 */
function handleDashboardCalendar_(params) {
  var access = requireDashboardAccess_(params);
  if (!access.ok) return access.response;

  var year = Number(params.year);
  var month = Number(params.month);
  if (!year || !month || month < 1 || month > 12) return fail_('bad_request', 'year and month (1-12) are required');

  var data = getDashboardCalendarData_(year, month);
  return ok_({ year: year, month: month, daysInMonth: data.daysInMonth, employees: data.employees, holidayDays: data.holidayDays });
}

/**
 * Web Dashboard's daily data endpoint (doGet -> dashboardDaily) -- who
 * showed up and who didn't on one specific day, for the executive-facing
 * "today at a glance" view. Same auth as handleDashboardSummary_, PLUS the
 * narrower daily-only viewer password (allowDailyOnly: true) -- this is the
 * one endpoint attendance-dashboard/daily.html (the employee-facing page)
 * is allowed to reach with that password; Summary/Calendar deliberately
 * don't opt in, so that password can never unlock Monthly/OT-Special data
 * even if someone takes it straight to the full Dashboard's login form.
 *
 * Splits every active employee into (at most) one of four buckets, so an
 * admin can tell apart, at a glance: didn't come at all vs. came late vs.
 * already on leave vs. came on time -- instead of everyone who tapped in
 * reading as one undifferentiated "present":
 *   - onLeave: the day's shift IS one of FULL_DAY_OFF_SHIFTS (Annual/Sick/
 *     Unpaid/Paid Special/Substitutional/Maternity Leave, or Holiday) --
 *     checked FIRST, before even looking for a real punch, so a day marked
 *     full-day Leave always reads as onLeave even if the employee tapped IN
 *     briefly before going home (e.g. came in, felt sick, left -- the whole
 *     day is still marked Sick Leave). This used to be the opposite -- a
 *     real IN always won and showed as onTime/late no matter what was
 *     scheduled -- but that let this endpoint disagree with the Monthly/
 *     Summary "Days Worked" figures, which also now treat a full-day Leave
 *     cell as not-worked regardless of a punch (see sumMonthTotals_'s own
 *     comment). Confirmed with the user (2026-10-30): Leave wins here too,
 *     for consistency, even though it means a punch on a Leave day no
 *     longer surfaces its check-in/out time on this view (it's still a real
 *     row in AttendanceLog, just not shown in this bucket).
 *   - onTime / late: tapped IN today and the day is NOT a full-day Leave --
 *     a real IN is never excluded just because nothing was scheduled, being
 *     present is unambiguous evidence either way, only Leave itself
 *     overrides that. Which of the two comes straight from that IN row's
 *     own Late column (already computed at check-in time / by
 *     recomputeLateAndOt_ -- see isLate_), EXCEPT when the day is currently
 *     scheduled as an "Event ..." shift -- that always overrides to onTime
 *     regardless of the stored flag (see the Event paragraph below), so a
 *     stale Late=TRUE left over from before a day got relabeled Event can't
 *     leak into this endpoint without waiting on a recompute run first.
 *     Both listed with the person's check-in time (earliest IN of the day,
 *     if more than one).
 *   - absent: never tapped in, and the day's shift is NOT a full-day Leave
 *     type -- this includes a genuine scheduled shift the employee skipped
 *     AND a blank Schedule cell, since admins no longer pre-fill normal work
 *     shifts ahead of time (employees pick their own shift at the Kiosk when
 *     they check in -- see getScheduledShift_'s ShiftPicked fallback in
 *     Attendance.gs). A blank cell today means "an ordinary work day,
 *     nothing marked off", not "not scheduled yet"; an intentional day off
 *     is only ever a real FULL_DAY_OFF_SHIFTS value an admin wrote in.
 *
 * An "Event ..." shift is a fifth case, checked before absent and
 * overriding onTime/late above (never reached for a day already claimed by
 * the onLeave check, since Event/Special shift strings and
 * FULL_DAY_OFF_SHIFTS strings never overlap): no matter whether the person
 * taps IN, taps OUT only, taps both, or never taps at all, and no matter
 * whether the day was scheduled Event from the start or relabeled Event
 * afterward, it always reads as onTime, immediately, with no recompute
 * needed first -- same "counts as a full day worked, never late/absent"
 * rule sumMonthTotals_ and the Report grid already apply unconditionally
 * from the current schedule (see isEventShift_), kept in parity with this
 * endpoint on purpose so the Daily and Monthly views can never disagree
 * about the same employee/day.
 */
function handleDashboardDaily_(params) {
  var access = requireDashboardAccess_(params, { allowDailyOnly: true });
  if (!access.ok) return access.response;

  var year = Number(params.year);
  var month = Number(params.month);
  var day = Number(params.day);
  if (!year || !month || month < 1 || month > 12 || !day || day < 1 || day > 31) {
    return fail_('bad_request', 'year, month (1-12), and day are required');
  }
  var daysInMonth = new Date(year, month, 0).getDate();
  if (day > daysInMonth) return fail_('bad_request', 'day ' + day + ' does not exist in ' + year + '-' + month);
  var targetDate = new Date(year, month - 1, day);
  var tz = Session.getScriptTimeZone();

  var scheduledShiftsForMonth = getScheduledShiftsForMonth_(year, month);
  var activeEmployees = getAllEmployees_().filter(function (emp) {
    return isTrue_(emp.Active) && !isDashboardExcludedEmployee_(emp);
  });

  // Earliest IN of the day wins if there's more than one (offline sync
  // duplicate, etc.) -- same convention getMonthLogsByEmployee_ uses. Late
  // comes straight from that same row's own Late column (already computed
  // at check-in time / by recomputeLateAndOt_ -- see isLate_), not
  // recomputed here, so this can never quietly drift from the Monthly
  // Late count for the exact same day.
  var logValues = getSheet_('AttendanceLog').getDataRange().getValues();
  var logHeaders = logValues[0];
  var idCol = logHeaders.indexOf('EmployeeID');
  var tsCol = logHeaders.indexOf('Timestamp');
  var typeCol = logHeaders.indexOf('Type');
  var lateCol = logHeaders.indexOf('Late');
  // -1 until every kiosk tablet is running a build that sends this (see
  // deviceBranch.ts) -- older builds simply never wrote this column's
  // value for their taps, so it reads back blank for those rows, same as
  // -1 guard below handles the column not existing at all yet.
  var punchBranchCol = logHeaders.indexOf('PunchBranch');
  var inRowByEmployee = {};
  // Latest OUT of the day wins (opposite of IN's earliest-wins) -- if
  // there's more than one, the last one is the real end-of-day departure;
  // an earlier one is more likely a correction tap. Only used to compare
  // against the IN branch below (see onTime/late entries' outPunchBranch)
  // -- never affects the onTime/late/absent/onLeave classification itself,
  // which stays IN-only as it already was.
  var outRowByEmployee = {};
  // Real completed break minutes so far on targetDate, per employee --
  // collected in the SAME single pass as inRowByEmployee/outRowByEmployee
  // above (not a separate per-employee call into sumCompletedBreakMinutesToday_
  // for each of activeEmployees -- that would rescan the whole, unbounded
  // AttendanceLog once per checked-in employee, O(rows x employees) instead
  // of O(rows), and this sheet has no archiving so `rows` only grows).
  // Paired into breakMinutesByEmployee after the loop, below.
  var breakEventsByEmployee = {};
  var now = new Date();
  // Exclusive upper bound: start of the NEXT calendar day (not
  // 23:59:59 -- that misses any event timestamped in the last second of
  // the target day, e.g. 23:59:59.500). For "today" this is simply `now`.
  var breakWindowEnd = isSameDay_(targetDate, now) ? now : new Date(year, month - 1, day + 1, 0, 0, 0);
  var dayStart = startOfDay_(targetDate);

  for (var i = 1; i < logValues.length; i++) {
    var rowType = logValues[i][typeCol];
    var ts = new Date(logValues[i][tsCol]);
    if (rowType === 'BREAK_START' || rowType === 'BREAK_END') {
      if (ts.getTime() < dayStart.getTime() || ts.getTime() >= breakWindowEnd.getTime()) continue;
      var breakEmpId = String(logValues[i][idCol]);
      if (!breakEventsByEmployee[breakEmpId]) breakEventsByEmployee[breakEmpId] = [];
      breakEventsByEmployee[breakEmpId].push({ ts: ts, type: rowType });
      continue;
    }
    if (rowType !== 'IN' && rowType !== 'OUT') continue;
    if (!isSameDay_(ts, targetDate)) continue;
    var empId = String(logValues[i][idCol]);
    var rowPunchBranch = punchBranchCol !== -1 ? String(logValues[i][punchBranchCol] || '') : '';
    if (rowType === 'IN') {
      if (!inRowByEmployee[empId] || ts < inRowByEmployee[empId].ts) {
        // Same -1 guard as aggregateYearSummary_/getMonthLogsByEmployee_'s
        // identical Late-column reads -- if the column's ever missing/
        // renamed, fail safe to "not late" rather than reading
        // logValues[i][-1].
        inRowByEmployee[empId] = {
          ts: ts,
          late: lateCol !== -1 ? isTrue_(logValues[i][lateCol]) : false,
          punchBranch: rowPunchBranch
        };
      }
    } else if (!outRowByEmployee[empId] || ts > outRowByEmployee[empId].ts) {
      outRowByEmployee[empId] = { ts: ts, punchBranch: rowPunchBranch };
    }
  }

  // Pair each employee's break events chronologically -- same PAIRING rule
  // as sumCompletedBreakMinutesToday_/aggregateMonthLogs_: sum every
  // COMPLETE BREAK_START->BREAK_END pair; an unmatched trailing BREAK_START
  // (a forgotten Back from Break, or the just-in-progress one) contributes
  // nothing. Known accepted gap: a break that starts before dayStart or
  // ends after breakWindowEnd (crossing midnight) is invisible to THIS
  // per-day view on both the start and end day, since each day's window is
  // scanned independently here -- unlike the Monthly Report
  // (aggregateMonthLogs_), which pairs a whole month at once and can't miss
  // it. Not fixed here: real shifts at this org run nowhere near midnight,
  // and attributing a split pair to "today" vs "yesterday" for a single-day
  // view has no unambiguous right answer anyway.
  //
  // Per-pair minutes DO diverge from aggregateMonthLogs_ here, though: this
  // feeds the Dashboard's "over the daily budget" red flag, which must
  // agree with what the Kiosk itself told the employee (sumCompletedBreak
  // MinutesToday_/recordBreak_, Attendance.gs) -- so this applies the same
  // discountedBreakMinutes_ (BREAK_WALK_DISCOUNT_MINUTES) per pair.
  // aggregateMonthLogs_'s Report-tab "Break (min)" column deliberately does
  // NOT apply it (that column is the real, undiscounted payroll figure) --
  // the two are allowed to disagree on purpose; see
  // discountedBreakMinutes_'s own doc comment.
  var breakMinutesByEmployee = {};
  Object.keys(breakEventsByEmployee).forEach(function (empId) {
    var events = breakEventsByEmployee[empId];
    events.sort(function (a, b) { return a.ts.getTime() - b.ts.getTime(); });
    var totalMinutes = 0;
    var openStart = null;
    for (var e = 0; e < events.length; e++) {
      if (events[e].type === 'BREAK_START') {
        openStart = events[e].ts;
      } else if (openStart) {
        totalMinutes += discountedBreakMinutes_(Math.round((events[e].ts.getTime() - openStart.getTime()) / 60000));
        openStart = null;
      }
    }
    breakMinutesByEmployee[empId] = totalMinutes;
  });

  var onTime = [];
  var late = [];
  var absent = [];
  var onLeave = [];
  activeEmployees.forEach(function (emp) {
    var shift = (scheduledShiftsForMonth[emp.EmployeeID] && scheduledShiftsForMonth[emp.EmployeeID][day]) || '';

    // Checked first, before even looking for a real punch -- a full-day
    // Leave cell wins outright now, same precedence sumMonthTotals_ /
    // aggregateYearSummary_ apply to "Days Worked" (see their own comments).
    // Means a brief IN tap on a day marked e.g. Sick Leave shows up here as
    // onLeave, not onTime/late -- that punch is still a real AttendanceLog
    // row, just not surfaced by this endpoint's bucket for that day.
    if (FULL_DAY_OFF_SHIFTS.indexOf(shift) !== -1) {
      onLeave.push({ employeeId: emp.EmployeeID, name: emp.Name, department: emp.Department, branch: emp.Branch || '', shift: shift });
      return;
    }

    var inRow = inRowByEmployee[emp.EmployeeID];

    if (inRow) {
      var outRow = outRowByEmployee[emp.EmployeeID];
      var punchEntry = {
        employeeId: emp.EmployeeID, name: emp.Name, department: emp.Department, branch: emp.Branch || '',
        inTime: Utilities.formatDate(inRow.ts, tz, 'HH:mm'),
        // Where they actually tapped -- separate from `branch` above (their
        // assigned home branch in Employees), which stays what it always
        // was. Blank for a tablet still running a pre-PunchBranch build,
        // not "unassigned"; the frontend shows that as "Unknown", never a
        // blank/missing-looking value that could read as an error.
        punchBranch: inRow.punchBranch,
        // null (not '') specifically means "hasn't tapped OUT yet today" --
        // the frontend only treats a genuine PP/TL-vs-PP/TL disagreement as
        // a real mismatch worth flagging, never "still clocked in" or
        // "OUT tap exists but its own branch is unknown".
        outPunchBranch: outRow ? outRow.punchBranch : null,
        // Visibility only, same as everywhere else break minutes show up --
        // real elapsed time across every COMPLETE break so far today; an
        // in-progress (not yet ended) break contributes nothing until it ends.
        breakMinutes: breakMinutesByEmployee[emp.EmployeeID] || 0,
        // Named pickedShift, not shift -- the frontend (buildNameChip,
        // index.html) already uses `'shift' in emp` to tell an Absent/On
        // Leave chip (carries `shift`, never `inTime`) apart from an On
        // Time/Late chip (carries `inTime`, never used to carry `shift`
        // before this). Reusing the key `shift` here would silently flip
        // that discriminator and make a checked-in employee's chip show
        // their shift INSTEAD OF their time-in. `shift` itself is the same
        // variable isLateNow below already uses to decide Late, so this is
        // free -- no new read, just exposing a value already computed.
        pickedShift: shift,
        // null (not '') specifically means "hasn't tapped OUT yet today",
        // same convention as outPunchBranch just above -- the frontend
        // shows a "not yet" placeholder for null, never an empty-looking gap.
        outTime: outRow ? Utilities.formatDate(outRow.ts, tz, 'HH:mm') : null
      };
      // isNoLateNoOtShift_(shift) overrides a stale stored Late=TRUE the same
      // way sumMonthTotals_ already does unconditionally from the CURRENT
      // schedule -- without this, a day relabeled Event/Special AFTER a late
      // punch would show late here but not-late in the Monthly view until an
      // admin remembers to run "Recompute Late/OT for One Month", the two
      // silently disagreeing on the same employee/day in the meantime.
      var isLateNow = inRow.late && !isNoLateNoOtShift_(shift);
      (isLateNow ? late : onTime).push(punchEntry);
      return;
    }
    if (isNoLateNoOtShift_(shift)) {
      // An Event day always counts as present/on-time even with no real IN
      // tap at all -- same rule sumMonthTotals_ and the Report grid already
      // apply; without this the Dashboard would show someone at an
      // off-site event as a no-show. Also covers the END day of an overnight
      // Special Shift (isSpecialShift_), which by construction never has its
      // own real IN either -- without this it would misclassify as Absent
      // (see the "no shift = Absent" rule) instead of reading as still
      // on-shift. Synthetic in-time from the shift's own official/picked
      // start, matching the "clean official hours" behavior
      // eventShiftOverrideTimestamp_ already gives a REAL punch on an Event
      // day (for Special, this is just the picked start time re-parsed from
      // the string -- cosmetic on the END day, not a real "arrival"). There's
      // still no real IN here, so punchBranch stays blank rather than
      // claiming a branch nobody actually tapped at -- but a stray OUT-only
      // punch (no matching IN, same real case sumMonthTotals_'s own comment
      // calls out) is real data and must still surface its own branch/
      // mismatch info, not get silently dropped just because this is the
      // Event/Special branch.
      var eventOutRow = outRowByEmployee[emp.EmployeeID];
      var eventStartMinutes = getShiftStartMinutes_(shift);
      onTime.push({
        employeeId: emp.EmployeeID, name: emp.Name, department: emp.Department, branch: emp.Branch || '',
        inTime: eventStartMinutes !== null ? minutesToHHMM_(eventStartMinutes) : '',
        punchBranch: '',
        outPunchBranch: eventOutRow ? eventOutRow.punchBranch : null,
        // Same pickedShift/outTime fields as the real-IN punchEntry above,
        // for consistency -- see that block's own comment for why pickedShift
        // (not shift) is the key name. eventOutRow already resolved above
        // (for outPunchBranch); reused here rather than re-reading.
        pickedShift: shift,
        outTime: eventOutRow ? Utilities.formatDate(eventOutRow.ts, tz, 'HH:mm') : null
      });
      return;
    }
    // FULL_DAY_OFF_SHIFTS already handled above, so whatever reaches here
    // with no real IN and no Event/Special override is a genuine no-show.
    absent.push({ employeeId: emp.EmployeeID, name: emp.Name, department: emp.Department, branch: emp.Branch || '', shift: shift });
  });

  return ok_({
    year: year,
    month: month,
    day: day,
    onTimeCount: onTime.length,
    lateCount: late.length,
    absentCount: absent.length,
    onLeaveCount: onLeave.length,
    onTime: onTime,
    late: late,
    absent: absent,
    onLeave: onLeave
  });
}
