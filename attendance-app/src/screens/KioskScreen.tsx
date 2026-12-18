import React, { useEffect, useRef, useState } from 'react';
import { View, Text, StyleSheet, Pressable, ScrollView, ActivityIndicator, FlatList, NativeSyntheticEvent, NativeScrollEvent, Modal, useWindowDimensions, LayoutChangeEvent } from 'react-native';
import { LinearGradient } from 'expo-linear-gradient';
import * as Haptics from 'expo-haptics';
import Constants from 'expo-constants';
import { NativeStackScreenProps } from '@react-navigation/native-stack';
import { RootStackParamList } from '../navigation/types';
import { kioskCheckin, kioskBreak, kioskLookupPin, kioskMyAttendance, kioskMyAttendanceBulk, verifyKioskExitPin, ScheduleDay } from '../api/client';
import { useNetworkStatus } from '../hooks/useNetworkStatus';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useOfflineSync } from '../hooks/useOfflineSync';
import { useScheduleSync } from '../hooks/useScheduleSync';
import { useSession } from '../context/SessionContext';
import { lookupPinLocally } from '../utils/employeeDirectory';
import { enqueueCheckin } from '../utils/offlineQueue';
import { setLocalOnBreak, getLocalBreakStartedAt, getTrustedLocalBreakState, adoptDirectoryBreakState } from '../utils/breakState';
import { addEstimatedOfflineBreakMinutes, setConfirmedTotalMinutesToday, seedFromDirectoryIfUnknown, getTodayTotalMinutes } from '../utils/breakMinutesCache';
import { setLocalCheckedInToday, getLocalCheckedInRecordToday, clearLocalCheckedInToday } from '../utils/checkinState';
import { getDeviceBranch } from '../utils/deviceBranch';
import {
  cacheScheduleMonth,
  getCachedScheduleMonth,
  CachedMonth,
  cacheCurrentScheduleSnapshot,
  getCurrentScheduleSnapshot
} from '../utils/scheduleCache';
import { configureCheckinAudio, playCheckinSound, playCheckoutSound, playBreakStartSound, playBreakEndSound } from '../utils/sound';

type Props = NativeStackScreenProps<RootStackParamList, 'Kiosk'>;

// Read straight from app.config.ts's `version` at build time -- lets anyone
// check which build is on a given tablet without pulling the APK apart.
const APP_VERSION = Constants.expoConfig?.version ?? 'unknown';

const PIN_LENGTH = 4;
const FEEDBACK_DURATION_MS = 4000; // was 2500 -- too short to read (e.g. break minutes remaining) before it auto-dismissed
const ERROR_FLASH_DURATION_MS = 1200;
const CONFIRM_TIMEOUT_MS = 20000; // auto-cancel back to the PIN screen if nobody confirms -- shared kiosk, don't leave someone else's name up
const SCHEDULE_IDLE_TIMEOUT_MS = 60000; // auto-return to IN/OUT from the Schedule screens if nobody touches the screen -- longer than CONFIRM_TIMEOUT_MS above since reading a whole month's calendar legitimately takes longer than confirming a single IN/OUT tap (bumped 30s -> 60s, 2026-10-20, more to read now that the summary grid below the calendar covers Late/Over Break/Allowance too, not just OT)
const AUTO_IN_START_HOUR = 5; // morning arrival window -- pre-select IN from this hour...
const AUTO_IN_END_HOUR = 9; // ...up to (not including) this hour

// Mirrors the backend's STANDARD_SHIFT_CHOICES (Attendance.gs) -- used ONLY
// as a fallback when a PIN lookup ever comes back with an empty shifts
// list (shouldn't normally happen; the server always sends at least these
// 3), so a stale-format cached directory entry from before this feature
// existed can never leave someone stuck at the shift picker with nothing
// to tap. Never includes anyone's ExtraShift -- that always has to come
// from the server/cache, there's no safe way to guess it here.
const DEFAULT_SHIFT_CHOICES = ['7:00-16:00', '7:30-16:30', '8:00-17:00'];

// Mirrors the backend's VALID_BREAK_DURATIONS (Attendance.gs) -- the
// employee's own pick of how long they intend to be gone when starting a
// break.
const BREAK_DURATION_CHOICES = [15, 30, 45, 60];

// Special Shift time sliders -- 15-min steps, same granularity as
// BREAK_DURATION_CHOICES above. "H:MM"/"HH:MM" output, never zero-padded
// hour, matching the backend's own isValidSpecialShiftSubmission_ regex
// (Attendance.gs) exactly.
const SPECIAL_SHIFT_STEP_MINUTES = 15;
function minutesToClockLabel_(totalMinutes: number): string {
  const h = Math.floor(totalMinutes / 60) % 24;
  const m = totalMinutes % 60;
  return `${h}:${String(m).padStart(2, '0')}`;
}
// Nearest 15-min step at or before `now` -- used as the Special Shift
// start slider's default so it reads as "about now", not an arbitrary 0:00.
function nowRoundedToStep_(): number {
  const now = new Date();
  const raw = now.getHours() * 60 + now.getMinutes();
  return Math.floor(raw / SPECIAL_SHIFT_STEP_MINUTES) * SPECIAL_SHIFT_STEP_MINUTES;
}

// Mirrors the backend's DAILY_BREAK_BUDGET_MINUTES (Attendance.gs). The
// feedback card's own "minutes left" after confirming a Back from Break
// still always uses the server's own authoritative remainingMinutes
// directly (never this constant, for THAT one figure) -- but this constant
// IS used client-side for "minutes OVER" (see minutesOverBudget_ below) and,
// since 2026-10-16, for the persistent "break left today" status shown
// right after any lookup (applyBreakMinutesDisplay) -- both derived from
// the raw, unclamped totalMinutesUsedToday the server sends (online) or
// breakMinutesCache's own running total (offline), since neither of those
// is pre-clamped the way remainingMinutes is.
const DAILY_BREAK_BUDGET_MINUTES = 60;

// Mirrors the backend's BREAK_WALK_DISCOUNT_MINUTES/discountedBreakMinutes_
// (Attendance.gs, lowered from 4 to 3 on 2026-10-16 -- keep both in sync if
// this ever changes again) -- applied client-side to breakSessionMinutes
// (see queueOffline's BREAK_END branch below) before it's added to
// breakMinutesCache, so the offline ESTIMATE agrees with what the server
// will eventually confirm. Real bug this closes (2026-10-14, caught adding
// the "Over by X min" notification): without this, a round that's actually
// within budget once discounted could show a false "Over by X min" alarm
// offline, when the sync-confirmed total would say exactly 0 over. Applied
// once per completed round, exactly mirroring discountedBreakMinutes_'s own
// "per completed round" scope server-side -- never to an in-progress round,
// and never to the online path (the server's own remainingMinutes/
// totalMinutesUsedToday are already net of this).
const BREAK_WALK_DISCOUNT_MINUTES = 3;

// Shared by both the online (onConfirm, from res.totalMinutesUsedToday) and
// offline (queueOffline, from addEstimatedOfflineBreakMinutes's returned
// total) BREAK_END paths -- one function so "what counts as over budget,
// and by how much" can never drift between the two the way discounted
// minutes drifting between near-identical copies has already happened
// elsewhere in this codebase (see discountedBreakMinutes_'s own doc comment
// in Attendance.gs). Returns undefined (not 0) when not over, matching the
// Feedback type's own "absent means not applicable" convention for
// overMinutes/estimatedOverMinutes.
function minutesOverBudget_(totalUsedMinutes: number): number | undefined {
  return totalUsedMinutes > DAILY_BREAK_BUDGET_MINUTES ? totalUsedMinutes - DAILY_BREAK_BUDGET_MINUTES : undefined;
}

// The two busiest windows -- most of the workforce clocks in/out within a
// couple minutes of each other, so during these, skip the network round-trip
// entirely and go straight to the same local-queue path already used when
// actually offline: enqueue immediately (see queueOffline), sync happens in
// the background moments later via useOfflineSync. Local device time; end
// is exclusive. The decision is locked in once per visit at PIN-lookup time
// (see forcedOffline below), not re-checked at Confirm -- otherwise someone
// who starts right as a window closes could see inconsistent behavior
// between the lookup and the confirm step.
const PEAK_OFFLINE_WINDOWS: { startMin: number; endMin: number }[] = [
  { startMin: 7 * 60 + 57, endMin: 8 * 60 + 0 }, // 7:57–8:00
  { startMin: 17 * 60 + 0, endMin: 17 * 60 + 3 } // 17:00–17:03
];

function isPeakOfflineWindowNow(): boolean {
  const now = new Date();
  const minutesNow = now.getHours() * 60 + now.getMinutes();
  return PEAK_OFFLINE_WINDOWS.some((w) => minutesNow >= w.startMin && minutesNow < w.endMin);
}
const KEYPAD_ROWS = [
  ['1', '2', '3'],
  ['4', '5', '6'],
  ['7', '8', '9'],
  ['clear', '0', 'back']
];
const MONTH_NAMES = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December'
];
// Monday->Sunday (2026-10-20 -- was Sunday->Saturday) -- buildCalendarWeeks'
// own firstWeekday remap below must stay in sync with this exact order.
const WEEKDAY_HEADERS = ['M', 'T', 'W', 'T', 'F', 'S', 'S'];
// Column indexes for the weekend tint below (2026-10-20) -- named and
// shared by both the header row's and the day grid's render loops, rather
// than two separate `=== 5`/`=== 6` literals that could drift apart if
// the column order ever changes again (as it already did once).
const SATURDAY_COLUMN_INDEX = 5;
const SUNDAY_COLUMN_INDEX = 6;

// ScheduleDay's `note` is set only for a day with no actual punch that was
// scheduled as something other than a real clock-time shift (Leave,
// Holiday, and any future addition like Sick Leave -- the server decides
// this generically, nothing here needs updating when a new one is added).
// Shown instead of the (blank) time-in/time-out for that day.
type CalendarCell = { day: number; entry?: ScheduleDay } | null;

// A hand-estimated total-height budget for the calendar grid (divide by
// week count, same height every month) was tried first (2026-10-20) and
// missed badly on the real device -- rows rendered visibly taller than
// intended and the screen still needed scrolling to reach the Done
// button, on a MONTH THIS DEVICE HAD ALREADY SHOWN FITTING BEFORE (5
// weeks). Since there's no reliable way to predict the real device's
// status bar height, font metrics, or exactly how much room the
// surrounding chrome (title/nav/legend/stats grid/Done button) actually
// takes from inside this file, the fix is to stop guessing and MEASURE
// it at runtime instead -- see aboveGridHeight/belowGridHeight and
// useWindowDimensions() below, where cellHeight is computed.
// Hard floor on cellHeight -- if the measured remaining space divided by
// the week count would come out shorter than this, a 6-week month's
// content (day number + 2 time lines, plus a dots row on a day with
// Late/OT/Over Break flags) would start clipping/overlapping inside each
// cell. Below this floor the grid is left at this minimum and the outer
// scheduleResultScroll (not a 6-week edge case rendering unreadably
// small) is what absorbs the overflow instead. Set with real margin
// above the ~78px nominal-font-size sum of that worst-case content
// (padding + day number + 2 time lines + dots row), not right at it --
// a custom font's actual line-height commonly exceeds its nominal
// fontSize, and this is the one place that difference would show up as
// clipped text instead of just a slightly taller box.
const MIN_CELL_HEIGHT = 96;
// Seed values for aboveGridHeight/belowGridHeight (useState calls below,
// and resetSchedule's cross-employee reset of them) -- named here so
// both places read the exact same starting guess instead of two literals
// that could silently drift apart. Rough estimates only, close enough
// that the very first paint (before onLayout's real measurement lands a
// frame later) isn't wildly oversized -- not meant to be accurate.
const INITIAL_ABOVE_GRID_HEIGHT = 140;
const INITIAL_BELOW_GRID_HEIGHT = 360;

// Lays the month out as a real calendar grid (leading/trailing blanks so day 1
// lands under its real weekday), instead of a flat list of only the days that
// have a record -- makes it easy to spot missed days at a glance.
function buildCalendarWeeks(year: number, month: number, days: ScheduleDay[]): CalendarCell[][] {
  const daysInMonth = new Date(year, month, 0).getDate();
  // Columns run Monday->Sunday (WEEKDAY_HEADERS below, 2026-10-20 -- was
  // Sunday->Saturday). Date.getDay() is always 0=Sunday..6=Saturday
  // regardless of this -- (getDay() + 6) % 7 is what remaps that to
  // 0=Monday..6=Sunday, matching the new column order, instead of the
  // plain getDay() this used to pad leading blanks with directly.
  const firstWeekday = (new Date(year, month - 1, 1).getDay() + 6) % 7;
  const byDay = new Map(days.map((d) => [d.day, d]));

  const cells: CalendarCell[] = [];
  for (let i = 0; i < firstWeekday; i++) cells.push(null);
  for (let day = 1; day <= daysInMonth; day++) cells.push({ day, entry: byDay.get(day) });
  while (cells.length % 7 !== 0) cells.push(null);

  const weeks: CalendarCell[][] = [];
  for (let i = 0; i < cells.length; i += 7) weeks.push(cells.slice(i, i + 7));
  return weeks;
}

type Feedback =
  | { kind: 'success'; type: 'IN' | 'OUT'; name: string; timestamp: string; late?: boolean; ot?: boolean; queued?: boolean }
  | {
      kind: 'break';
      type: 'BREAK_START' | 'BREAK_END';
      name: string;
      timestamp: string;
      durationMinutes?: number;
      // remainingMinutes: server-confirmed (online success only).
      // estimatedRemainingMinutes: on-device best-effort guess, offline only
      // -- always rendered with an "estimate" marker, never both set at once.
      // Both are clamped at 0 (see Attendance.gs's own comment on why --
      // "60 - remainingMinutes" would silently lie about true usage once
      // over budget), so overMinutes/estimatedOverMinutes carry the same
      // pairing (confirmed vs estimate) for "how far past 0" specifically --
      // without these, a break taken exactly up to budget and one taken
      // well past it both show the same "0 min left", with no way to tell
      // them apart. Only ever positive when set (a non-exceeded break just
      // doesn't set this field at all, same convention as every other
      // optional Feedback field here).
      remainingMinutes?: number;
      estimatedRemainingMinutes?: number;
      overMinutes?: number;
      estimatedOverMinutes?: number;
      queued?: boolean;
    }
  | { kind: 'error'; message: string };

// Same shape scheduleCache.ts's CachedMonth uses -- kept as one type so a
// value read from the cache and one from a live fetch are interchangeable
// wherever scheduleData gets set (see submitSchedulePin/goToScheduleMonth).
type ScheduleData = CachedMonth;

type Mode = 'checkin' | 'exit' | 'scheduleEntry' | 'scheduleResult';
// 'OUT_OT' is a regular OUT with the overtime flag set -- a third button so the
// kiosk can tell a genuine overtime departure apart from a normal one.
// BREAK_START/BREAK_END are visibility-only (see handleKioskBreak_
// server-side) -- recorded the same way as IN/OUT but never affect
// Late/OT/duration.
type Selection = 'IN' | 'OUT' | 'OUT_OT' | 'BREAK_START' | 'BREAK_END';

function Keypad({
  onPress,
  disabled,
  danger,
  light,
  schedule
}: {
  onPress: (key: string) => void;
  disabled?: boolean;
  danger?: boolean;
  light?: boolean;
  // white keys with a visible border -- for the blue Schedule background,
  // where the plain light-gray keys blended into the background.
  schedule?: boolean;
}) {
  return (
    <View style={styles.keypad}>
      {KEYPAD_ROWS.map((row, rowIndex) => (
        <View key={rowIndex} style={styles.keypadRow}>
          {row.map((key) => (
            <Pressable
              key={key}
              style={[styles.key, danger && styles.keyDanger, light && styles.keyLight, schedule && styles.keySchedule]}
              onPress={() => onPress(key)}
              disabled={disabled}
            >
              <Text
                style={[
                  key === 'clear' || key === 'back' ? styles.keyTextSmall : styles.keyText,
                  (light || schedule || danger) && styles.keyTextLight
                ]}
              >
                {key === 'clear' ? 'Clear\nล้าง' : key === 'back' ? '⌫' : key}
              </Text>
            </Pressable>
          ))}
        </View>
      ))}
    </View>
  );
}

function Dots({
  length,
  filled,
  error,
  danger,
  light,
  schedule
}: {
  length: number;
  filled: number;
  error?: boolean;
  danger?: boolean;
  light?: boolean;
  schedule?: boolean;
}) {
  return (
    <View style={styles.dots}>
      {Array.from({ length }).map((_, i) => (
        <View
          key={i}
          style={[
            styles.dot,
            danger && styles.dotDanger,
            light && styles.dotLight,
            schedule && styles.dotSchedule,
            i < filled &&
              (danger
                ? styles.dotFilledDanger
                : schedule
                ? styles.dotFilledSchedule
                : light
                ? styles.dotFilledLight
                : styles.dotFilled),
            error && styles.dotError
          ]}
        />
      ))}
    </View>
  );
}

// Wheel geometry shared by every WheelColumn -- WHEEL_ROW_HEIGHT must match
// wheelItemRow's fixed height in the stylesheet exactly, since getItemLayout
// below tells FlatList each row's position/size without it ever having to
// measure the real rendered views (required for scrollToOffset/
// initialScrollIndex to work before the first layout pass completes).
const WHEEL_ROW_HEIGHT = 40;
const WHEEL_VISIBLE_ROWS = 4;
const WHEEL_HEIGHT = WHEEL_ROW_HEIGHT * WHEEL_VISIBLE_ROWS;
// So the first and last row can still scroll all the way to the center --
// same reasoning a wheel-style UI always needs padding for, worked out as
// (visible window - one row) / 2 on each side.
const WHEEL_PADDING = (WHEEL_HEIGHT - WHEEL_ROW_HEIGHT) / 2;

// One spinning column of a two-column wheel (Hour, or Minute) -- picked the
// visual design the user approved from a set of mockup samples (mockup:
// plain size/opacity tiers marking how far a row sits from the centered
// selection, no colored highlight band). `values` is fixed for the whole
// column's lifetime (the Hour column always gets WHEEL_HOUR_VALUES, Minute
// always gets WHEEL_MINUTE_VALUES) -- only `selectedValue` changes.
function WheelColumn({
  values,
  selectedValue,
  onChange,
  onActivity,
  disabled
}: {
  values: number[];
  selectedValue: number;
  onChange: (value: number) => void;
  onActivity?: () => void;
  disabled?: boolean;
}) {
  const listRef = useRef<FlatList<number>>(null);
  const selectedIndex = values.indexOf(selectedValue);
  const [centeredIndex, setCenteredIndex] = useState(selectedIndex === -1 ? 0 : selectedIndex);
  // Distinguishes a scroll caused by the user's own finger from one caused
  // by the effect below reacting to an externally-changed selectedValue
  // (e.g. the Hour column silently rolling from 23 back to 0 isn't a thing
  // here, but Start/End are two independent columns sharing this same
  // component -- nothing should fight a drag that's actively in progress).
  const isDraggingRef = useRef(false);

  useEffect(() => {
    if (isDraggingRef.current) return;
    const idx = values.indexOf(selectedValue);
    if (idx === -1 || idx === centeredIndex) return;
    setCenteredIndex(idx);
    listRef.current?.scrollToOffset({ offset: idx * WHEEL_ROW_HEIGHT, animated: false });
    // values is stable per column instance (never re-created with different
    // contents), and centeredIndex updating from this same effect would
    // otherwise re-run it pointlessly -- only selectedValue driving it is
    // correct here.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedValue]);

  const snapToNearest = (e: NativeSyntheticEvent<NativeScrollEvent>) => {
    isDraggingRef.current = false;
    const rawIndex = Math.round(e.nativeEvent.contentOffset.y / WHEEL_ROW_HEIGHT);
    const idx = Math.max(0, Math.min(values.length - 1, rawIndex));
    if (idx !== centeredIndex) {
      setCenteredIndex(idx);
      // Not awaited, and wrapped so a rejection can never surface -- same
      // reasoning the onConfirm success paths already apply to Haptics
      // calls elsewhere in this file (a real incident: haptics throwing on
      // some devices was previously misread as the action itself failing).
      // Nothing here depends on the tick actually landing.
      Haptics.selectionAsync().catch(() => {});
    }
    const snapped = values[idx];
    if (snapped !== selectedValue) onChange(snapped);
  };

  return (
    <FlatList
      ref={listRef}
      data={values}
      keyExtractor={(v) => String(v)}
      style={styles.wheelColumn}
      contentContainerStyle={styles.wheelColumnContent}
      showsVerticalScrollIndicator={false}
      // This FlatList sits inside the outer checkinScroll ScrollView, same
      // vertical orientation -- without this, Android's touch-dispatch can
      // hand a drag that started on the wheel to the outer ScrollView
      // instead (RN's own VirtualizedList code warns about exactly this
      // nesting shape), making the wheel intermittently unresponsive on the
      // real tablet, which would defeat the entire point of replacing the
      // sliders with something more reliably grabbable.
      nestedScrollEnabled
      snapToInterval={WHEEL_ROW_HEIGHT}
      decelerationRate="fast"
      getItemLayout={(_, index) => ({ length: WHEEL_ROW_HEIGHT, offset: WHEEL_ROW_HEIGHT * index, index })}
      initialScrollIndex={centeredIndex}
      scrollEnabled={!disabled}
      onScrollBeginDrag={() => {
        isDraggingRef.current = true;
        onActivity?.();
      }}
      onScroll={(e) => {
        // Same two reasons HourMinuteSliders' old onValueChange-based
        // activity ping is documented for, applied to a scroll gesture
        // instead of a drag one: a FlatList's own PanResponder can consume
        // the touch stream before an ancestor View's onTouchStart ever
        // fires, and a slow, still-in-progress scroll must keep resetting
        // the idle timer for its whole duration, not just once at touch-down.
        onActivity?.();
        var rawIndex = Math.round(e.nativeEvent.contentOffset.y / WHEEL_ROW_HEIGHT);
        var idx = Math.max(0, Math.min(values.length - 1, rawIndex));
        if (idx !== centeredIndex) setCenteredIndex(idx);
      }}
      scrollEventThrottle={32}
      onMomentumScrollEnd={snapToNearest}
      onScrollEndDrag={(e) => {
        // A short flick can end the drag without RN ever firing
        // onMomentumScrollEnd (no/negligible residual velocity) -- snap here
        // too so a tiny nudge never leaves the wheel resting between rows.
        if (Math.abs(e.nativeEvent.velocity?.y ?? 0) < 0.05) snapToNearest(e);
      }}
      renderItem={({ item, index }) => {
        const distance = Math.abs(index - centeredIndex);
        const tierStyle = distance === 0 ? styles.wheelItemSelected : distance === 1 ? styles.wheelItemNear : styles.wheelItemFar;
        return (
          <View style={styles.wheelItemRow}>
            <Text style={[styles.wheelItemText, tierStyle]}>{String(item).padStart(2, '0')}</Text>
          </View>
        );
      }}
    />
  );
}

// Derived from SPECIAL_SHIFT_STEP_MINUTES instead of a hardcoded [0, 15, 30,
// 45] -- WheelColumn falls back to showing "00" (index 0) whenever
// selectedValue isn't one of `values` (see values.indexOf(selectedValue) ===
// -1 in its effect/initial state), so a literal array that silently drifted
// out of sync with the constant everything else derives its minute step
// from would show a wheel stuck at :00 while specialStartMinutes/
// specialEndMinutes -- and the value actually submitted -- held the real,
// un-displayed number. Deriving it here makes that class of bug impossible
// instead of relying on the comment next to a literal to be kept honest.
const WHEEL_MINUTE_VALUES = Array.from({ length: Math.ceil(60 / SPECIAL_SHIFT_STEP_MINUTES) }, (_, i) => i * SPECIAL_SHIFT_STEP_MINUTES);
const WHEEL_HOUR_VALUES = Array.from({ length: 24 }, (_, h) => h);

// Special Shift's start/end time input -- a two-column spinning wheel (Hour
// 0-23, Minute stopping only at 0/15/30/45), replacing the pair of sliders
// this used to be (see git history for that version and why it existed --
// a single 0-1425-minute slider was genuinely hard to land on precisely,
// and even the split Hour/Minute sliders that followed it tested as fiddly
// on the real tablet, which is what led to this wheel). Still just two
// numbers in, two numbers out -- callers keep their existing single "minutes
// since midnight" state (specialStartMinutes/specialEndMinutes) and just
// split/recombine it here, same contract HourMinuteSliders always had.
function HourMinuteSliders({
  hour,
  minute,
  onHourChange,
  onMinuteChange,
  onActivity,
  disabled
}: {
  hour: number;
  minute: number;
  onHourChange: (hour: number) => void;
  onMinuteChange: (minute: number) => void;
  onActivity?: () => void;
  disabled?: boolean;
}) {
  return (
    <View style={styles.wheelRow}>
      <WheelColumn values={WHEEL_HOUR_VALUES} selectedValue={hour} onChange={onHourChange} onActivity={onActivity} disabled={disabled} />
      <Text style={styles.wheelColon}>:</Text>
      <WheelColumn values={WHEEL_MINUTE_VALUES} selectedValue={minute} onChange={onMinuteChange} onActivity={onActivity} disabled={disabled} />
    </View>
  );
}

// One of the 4 My Schedule month-stat boxes (OT/Late/Over Break/Allowance) --
// shared markup so all 4 can only ever look and size identically (no risk of
// one getting a styling/copy fix the others don't), and so the Pressable-vs-
// plain-View choice (only the Allowance box is ever tappable, and only once
// it actually has itemized detail -- see hasAllowanceDetail below) lives in
// ONE place instead of two near-duplicate JSX blocks. `hint` is always
// rendered (even as '') rather than only when non-empty -- statsGridTapHint
// reserves a fixed height either way, so every box comes out the same total
// height regardless of which one(s) happen to have a hint this time.
function renderMyScheduleStatBox(label: string, value: string, color: string, hint: string = '', onPress?: () => void) {
  const Wrapper = onPress ? Pressable : View;
  return (
    <Wrapper style={styles.statsGridItem} {...(onPress ? { onPress } : {})}>
      <Text style={styles.otSummaryLabel}>{label}</Text>
      <Text style={[styles.otSummaryValue, { color }]} numberOfLines={1}>{value}</Text>
      <Text style={styles.statsGridTapHint} numberOfLines={1}>{hint}</Text>
    </Wrapper>
  );
}

// Two mini-stats side by side instead of renderMyScheduleStatBox's single
// big number, so two related figures can share one statsGridItem slot and
// keep the grid at 2x2 -- first built 2026-11-03 for Late + Over Break
// (freeing the slot Days Worked's new box needed that same day).
// Generalized 2026-11-14 (was hardcoded to Late/Over Break's own labels
// and colors) to a second call site, Days Worked + Unpaid Leave, which
// unlike Late/Over Break DOES have detail to expand into -- onPress is
// optional specifically so Late & Over Break's own call site (still
// nothing to tap) stays a plain, non-interactive View, same as before
// this generalization.
function renderMyScheduleMergedStatBox(
  label: string,
  leftValue: string, leftLabel: string, leftColor: string,
  rightValue: string, rightLabel: string, rightColor: string,
  onPress?: () => void
) {
  const Wrapper = onPress ? Pressable : View;
  return (
    <Wrapper style={styles.statsGridItem} {...(onPress ? { onPress } : {})}>
      <Text style={styles.otSummaryLabel}>{label}</Text>
      <View style={styles.mergedStatRow}>
        <View style={styles.miniStat}>
          <Text style={[styles.miniStatValue, { color: leftColor }]} numberOfLines={1}>{leftValue}</Text>
          <Text style={[styles.miniStatLabel, { color: leftColor }]}>{leftLabel}</Text>
        </View>
        <View style={styles.miniStat}>
          <Text style={[styles.miniStatValue, { color: rightColor }]} numberOfLines={1}>{rightValue}</Text>
          <Text style={[styles.miniStatLabel, { color: rightColor }]}>{rightLabel}</Text>
        </View>
      </View>
      <Text style={styles.statsGridTapHint} numberOfLines={1}>
        {onPress ? 'Tap for details / แตะเพื่อดูรายละเอียด' : ''}
      </Text>
    </Wrapper>
  );
}

// Shared shell for every "tap a stat box, see the itemized list + total"
// popup on this screen (Special Allowance, Unpaid Leave) -- extracted
// 2026-11-16 (real review catch) after the Unpaid Leave popup was first
// built as a ~40-line hand-copied near-duplicate of the Allowance one
// (only their *styles* had been centralized, as detailModal*, not the
// JSX itself). `rows` takes already-built row elements rather than a
// generic data array + renderItem -- the two current callers' rows
// differ enough (Allowance: label + amount; Unpaid Leave: a single date
// string, no amount) that a shared renderItem signature would need to
// support "maybe no second column" anyway, and callers already have
// `.map(...)` close at hand. Takes resetIdleTimer as a parameter rather
// than closing over it -- like renderMyScheduleStatBox/
// renderMyScheduleMergedStatBox above, this is a plain module-level
// function, not a method on the component, so it has no access to the
// component's own closures.
function renderDetailModal(
  visible: boolean,
  onClose: () => void,
  resetIdleTimer: () => void,
  title: string,
  subtitle: string,
  rows: React.ReactNode[],
  totalLabel: string,
  totalValue: string,
  // Defaults to detailModalTotalAmount's own baked-in SCHEDULE_ACCENT_DARK
  // (Allowance's total -- money owed TO the employee) when omitted.
  // Unpaid Leave's own call site overrides this to LATE_RED (added
  // 2026-11-16) -- a deduction reads as a warning, not the same accent
  // color a positive Allowance figure uses.
  totalColor?: string
) {
  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={onClose}>
      {/* Backdrop Pressable (not a 3rd-party library -- nothing else on
          this screen needed one either) so tapping outside the card
          closes it, same as the hardware back button (onRequestClose)
          and the Close button. onTouchStart/onTouchMove on the backdrop
          -- without them, time spent reading this modal doesn't count as
          activity (RN's Modal renders in its own native layer, outside
          the LinearGradient container the idle timer's own touch
          handlers are bound to), so SCHEDULE_IDLE_TIMEOUT_MS could fire
          and yank the screen back to PIN entry out from under someone
          still reading it. */}
      <Pressable
        style={styles.detailModalBackdrop}
        onPress={onClose}
        onTouchStart={resetIdleTimer}
        onTouchMove={resetIdleTimer}
      >
        {/* Swallows the tap so it doesn't bubble to the backdrop Pressable
            above and close the card the instant it's opened. */}
        <Pressable style={styles.detailModalCard} onPress={() => {}}>
          <Text style={styles.detailModalTitle}>{title}</Text>
          <Text style={styles.detailModalSubtitle}>{subtitle}</Text>
          {/* Scrollable, not a plain View -- a long row list would otherwise
              visually spill past the card's own maxHeight:'80%' cap (RN
              Views default to overflow:'visible') instead of scrolling. */}
          <ScrollView style={styles.detailModalList}>{rows}</ScrollView>
          <View style={styles.detailModalTotalRow}>
            <Text style={styles.detailModalTotalLabel}>{totalLabel}</Text>
            <Text style={[styles.detailModalTotalAmount, totalColor ? { color: totalColor } : null]}>{totalValue}</Text>
          </View>
          <Pressable style={styles.detailModalCloseButton} onPress={onClose}>
            <Text style={styles.buttonText}>Close / ปิด</Text>
          </Pressable>
        </Pressable>
      </Pressable>
    </Modal>
  );
}

export default function KioskScreen({ navigation }: Props) {
  const isConnected = useNetworkStatus();
  useOfflineSync(isConnected);
  useScheduleSync(isConnected);
  const { setKioskLocked } = useSession();
  const [mode, setMode] = useState<Mode>('checkin');

  const [pin, setPin] = useState('');
  const [lookupName, setLookupName] = useState<string | null>(null);
  // This employee's own pickable shifts (3 standard + their ExtraShift if
  // they have one) -- set alongside lookupName by both lookupPin's local
  // and live paths, so it's always in hand by the time the shift picker
  // could show. Falls back to DEFAULT_SHIFT_CHOICES (see below) if a
  // lookup ever comes back with an empty list -- shouldn't normally
  // happen (the server always sends at least the 3 standard ones), but
  // must never leave someone stuck unable to pick anything.
  const [shiftChoices, setShiftChoices] = useState<string[]>([]);
  const [selectedShift, setSelectedShift] = useState<string | null>(null);
  // Picked only for BREAK_START (see BREAK_DURATION_CHOICES) -- purely
  // informational (BreakPlannedMinutes server-side), never compared against
  // the real elapsed time or used to flag/auto-end anything.
  const [selectedBreakDuration, setSelectedBreakDuration] = useState<number | null>(null);
  // Special Shift sub-panel state -- see selectType/onConfirm below for how
  // these get folded into selectedShift (as a "Special H:MM-H:MM" string,
  // the same shape onConfirm already sends for a normal pick) rather than
  // being their own separate field the rest of the Confirm plumbing would
  // need to know about.
  const [specialShiftOpen, setSpecialShiftOpen] = useState(false);
  const [specialStartMinutes, setSpecialStartMinutes] = useState(0); // minutes since midnight, 0-1425, 15-min steps
  const [specialEndMinutes, setSpecialEndMinutes] = useState(0);
  const [specialEndsNextDay, setSpecialEndsNextDay] = useState(false);
  const [isLookingUp, setIsLookingUp] = useState(false);
  // Same reasoning as isConfirmingRef below -- state alone can't close a
  // same-tick double-invocation (e.g. a bounced touch on the 4th digit).
  const isLookingUpRef = useRef(false);
  // Bumped at the start of every lookupPin call -- lets the background
  // onBreak reconciliation below (fired after a local-directory hit) tell
  // whether it's still relevant by the time it resolves. Without this, a
  // slow response from an earlier PIN entry could land after the employee
  // has already moved on (re-entered the same PIN, or a different one) and
  // overwrite state a newer lookup already set more recently.
  const lookupGenerationRef = useRef(0);
  // Which PIN's data is currently safe to SHOW on screen -- set the moment
  // a lookup's name actually lands (tryLocalLookup, lookupPin's live
  // branch), cleared by resetCheckin. Deliberately separate from
  // lookupGenerationRef above: that one exists to dedupe/supersede LIVE
  // lookupPin calls against each other and gates the ENTIRE background
  // reconciliation callback, including the per-PIN AsyncStorage self-heal
  // writes (setLocalOnBreak/setLocalCheckedInToday) that are safe and
  // meant to run regardless of what's currently on screen -- a real
  // regression caught in review: gating resetCheckin on that same ref
  // meant a quick Confirm right after a local-hit lookup could suppress
  // its own background correction's self-heal entirely, including for the
  // SAME employee, not just a superseded one. This ref instead gates ONLY
  // applyServerBreakAndShiftState's UI state setters (see its own
  // comment), leaving the persistence writes unconditional.
  const displayedPinRef = useRef<string | null>(null);
  const [selection, setSelection] = useState<Selection | null>(null);
  // Whether this PIN is currently on break right now -- drives the Break
  // button's label (Start Break vs Back from Break). Comes from the live
  // lookupPin response when online; falls back to the on-device
  // kiosk_break_state_v1 marker (see breakState.ts) when the lookup used the
  // local directory instead. Defaults false (Start Break) -- the safe
  // default, since recordBreak_/recordOfflineSyncedBreak_ reject a
  // BREAK_START that's actually invalid (already_on_break) with a clear
  // error rather than silently corrupting anything, so guessing wrong here
  // is a UX inconvenience, not a data problem. The Break button ITSELF is
  // gated on alreadyCheckedInToday below (unlike IN/OUT/OUT_OT, which stay
  // ungated) -- an employee who hasn't clocked in yet has no valid break to
  // start, so hiding the button avoids a guaranteed not_clocked_in rejection
  // at Confirm instead of just tolerating it.
  const [onBreak, setOnBreak] = useState(false);
  // Resolved once per lookup, right alongside onBreak above (same source --
  // checkinState.ts) -- lets the morning auto-select effect below read this
  // synchronously instead of doing its own AsyncStorage round trip with
  // manual cancellation bookkeeping on every lookupName change.
  const [alreadyCheckedInToday, setAlreadyCheckedInToday] = useState(false);
  // Day-bounded (unlike alreadyCheckedInToday, which is 48h-bounded online --
  // see its own comment and client.ts's onShiftToday doc) -- the ONLY signal
  // the IN button's own visibility should use (see the typeRow render
  // below), so someone who merely forgot to tap OUT yesterday still sees
  // IN today, while someone genuinely still on shift (checked in today,
  // not yet out) never sees a second IN to mis-tap in the first place.
  const [onShiftToday, setOnShiftToday] = useState(false);
  // Shown right under "Hi, {name}" on every successful lookup, not just
  // after confirming a break action -- real feedback, 2026-10-16: a
  // persistent "break time left today" status someone can see just by
  // looking themselves up, not only in the transient feedback card that
  // used to be the only place this number ever appeared. null means "not
  // resolved yet" (nothing shown); breakMinutesOver is null/0 when not
  // over budget (undefined from minutesOverBudget_ normalized to null, same
  // "absent means not applicable" convention as the Feedback type's own
  // overMinutes/estimatedOverMinutes). breakMinutesIsEstimate mirrors the
  // feedback card's own online/offline distinction -- true whenever this
  // came from tryLocalLookup's on-device cache rather than a live
  // kioskLookupPin response.
  const [breakMinutesRemaining, setBreakMinutesRemaining] = useState<number | null>(null);
  const [breakMinutesOver, setBreakMinutesOver] = useState<number | null>(null);
  const [breakMinutesIsEstimate, setBreakMinutesIsEstimate] = useState(false);
  // Live "if you come back right now" projection for someone mid-break
  // (requested 2026-12-18): breakMinutesRemaining above only ever counts
  // COMPLETED rounds (sumCompletedBreakMinutesToday_, Attendance.gs), so an
  // employee 20 minutes into a break used to see "60 min left" on the
  // confirm screen and only learn the real figure after tapping Confirm.
  // breakMinutesUsedTotal keeps the unclamped completed-rounds total (the
  // clamped remaining/over pair can't be added to), currentBreakStartedAt the
  // open round's start, and breakNowTick just re-renders the line every 15s
  // while it's showing. Purely display -- nothing here is ever written to the
  // offline queue or the break-minutes cache, which still only change on a
  // real Confirm exactly as before.
  const [breakMinutesUsedTotal, setBreakMinutesUsedTotal] = useState<number | null>(null);
  const [currentBreakStartedAt, setCurrentBreakStartedAt] = useState<string | null>(null);
  const [breakNowTick, setBreakNowTick] = useState(0);
  const [isProcessing, setIsProcessing] = useState(false);
  // Mirrors isProcessing but read/written synchronously -- same reasoning as
  // isChangingScheduleMonthRef below: state doesn't land until the next
  // render, so two Confirm taps close enough together (inside the same
  // event-loop tick) could both still read isProcessing as false and both
  // proceed. This ref is the actual re-entrancy guard; the state is just
  // for disabling/animating the UI.
  const isConfirmingRef = useRef(false);
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  const feedbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Set only for a lookup that fails for a retriable reason AND has no local
  // fallback either -- pin stays put so "Try Again" can resubmit it as-is.
  // Confirm has no equivalent: a connectivity failure there gets queued
  // offline automatically instead of asking the employee to retry (see queueOffline).
  const [lookupIssue, setLookupIssue] = useState<string | null>(null);
  // Locked in once per visit by lookupPin -- true only when we're inside a
  // peak window AND the PIN resolved from the on-device cache (see
  // PEAK_OFFLINE_WINDOWS above). Reused as-is by onConfirm so the whole
  // visit behaves consistently even if the window closes mid-interaction.
  const [forcedOffline, setForcedOffline] = useState(false);

  const [exitPin, setExitPin] = useState('');
  const [exitError, setExitError] = useState(false);
  const [isVerifyingExit, setIsVerifyingExit] = useState(false);
  // Flipped by the Exit screen's Cancel button (which itself isn't blocked
  // while a verify is in flight -- REQUEST_TIMEOUT_MS is 15s and trapping
  // the admin on this screen for that long would be worse). Checked when
  // verifyKioskExitPin finally resolves so a late "success" that arrives
  // after Cancel can't still unlock the kiosk / navigate to Admin out from
  // under whatever the admin is doing by then.
  // Identifies which submitExitPin call is the current one -- bumped by
  // Cancel (and by a fresh submit) so a verifyKioskExitPin response that
  // finally arrives after the admin already cancelled (or started a new
  // attempt) can tell it's stale and neither act on it nor clobber
  // whatever newer state is now in progress. A plain boolean "cancelled"
  // flag isn't enough here: Cancel needs to unblock the keypad immediately
  // (see isVerifyingExitRef below), and if the admin then re-enters a PIN
  // right away, the OLD request's own `finally` must not be the one to
  // decide when the NEW request's isVerifyingExit gets cleared.
  const exitRequestIdRef = useRef(0);
  // Same reasoning as isConfirmingRef/isLookingUpRef -- closes the
  // same-tick double-invocation gap that state alone can't.
  const isVerifyingExitRef = useRef(false);

  // Same reasoning as exitRequestIdRef above, for submitSchedulePin: bumped
  // by resetSchedule (Cancel/Done/the Schedule idle timeout below) so a
  // fetch that was already in flight when the employee left the Schedule
  // screen can tell its own result is stale and skip reopening
  // scheduleResult or overwriting scheduleData out from under whatever's on
  // screen now (e.g. the next employee's own PIN entry).
  //
  // A SEPARATE counter from scheduleMonthNavRequestIdRef below on purpose,
  // even though both exist for the same reason and both get bumped by
  // resetSchedule -- submitSchedulePin and goToScheduleMonth each own a
  // disjoint set of flags to clear on staleness (isLoadingSchedule here,
  // isChangingScheduleMonthRef/isChangingScheduleMonth there), and the
  // "skip clearing, whichever call IS still current owns it" logic in each
  // function only holds if "current" is judged against that function's OWN
  // calls (plus resetSchedule) -- sharing one counter between both meant
  // the Refresh button and the Prev/Next buttons (both reachable at once on
  // scheduleResult) could invalidate EACH OTHER's requestId, and the
  // invalidated side would then skip clearing flags that only ITS function
  // ever sets, leaving them stuck true for the rest of the viewing session
  // (a real bug caught in review -- do not re-merge these back into one ref).
  const scheduleRequestIdRef = useRef(0);
  const scheduleMonthNavRequestIdRef = useRef(0);

  const [schedulePin, setSchedulePin] = useState('');
  const [scheduleError, setScheduleError] = useState(false);
  const [isLoadingSchedule, setIsLoadingSchedule] = useState(false);
  const [scheduleData, setScheduleData] = useState<ScheduleData | null>(null);
  // Itemized Allowance breakdown modal (which entries make up allowanceTotal
  // this month) -- reset in resetSchedule (so it never silently reopens
  // already-expanded the next time someone else uses this shared tablet)
  // and whenever the viewed month/employee changes below (so Prev/Next
  // paging never leaves last month's itemized list on screen under this
  // month's total).
  const [showAllowanceDetail, setShowAllowanceDetail] = useState(false);
  // Same reset/close-on-navigate treatment as showAllowanceDetail just
  // above -- backs the Days Worked & Unpaid Leave box's own tap-to-expand
  // popup (added 2026-11-14).
  const [showUnpaidLeaveDetail, setShowUnpaidLeaveDetail] = useState(false);
  // Real on-device measurements (onLayout below) of everything around the
  // calendar grid on the scheduleResult screen, used to compute cellHeight
  // -- see MIN_CELL_HEIGHT's own comment for why a hand-estimated budget
  // was dropped in favor of this. Seeded with rough guesses (not 0) so the
  // very first paint isn't wildly oversized before onLayout's first real
  // measurement lands a frame later -- close enough to avoid a visible
  // jump, not meant to be the number actually used for long.
  const [aboveGridHeight, setAboveGridHeight] = useState(INITIAL_ABOVE_GRID_HEIGHT);
  const [belowGridHeight, setBelowGridHeight] = useState(INITIAL_BELOW_GRID_HEIGHT);
  const { height: windowHeight } = useWindowDimensions();
  // This Expo SDK defaults to edge-to-edge on Android, so the window
  // height above can include real area the status/navigation bar
  // physically occupies -- insets.top/bottom is what the content area
  // actually has left after that, which cellHeight's calculation below
  // needs subtracted too or it overestimates the space actually available
  // and renders the grid taller than fits (the exact symptom reported
  // after CALENDAR_GRID_HEIGHT's original hand-estimate, and plausibly
  // this same gap's fault even with a real measurement feeding it).
  const safeAreaInsets = useSafeAreaInsets();
  // Set only for a lookup that fails for a retriable reason (timeout/no
  // connection) -- pin stays put so "Try Again" can resubmit it as-is,
  // same pattern as lookupIssue on the main check-in screen.
  const [scheduleIssue, setScheduleIssue] = useState<string | null>(null);
  // Remembered from the PIN that got scheduleData in the first place, so
  // paging to an earlier/later month can re-call kioskMyAttendance without
  // making the employee type their code in again.
  const [scheduleAuthPin, setScheduleAuthPin] = useState('');
  const [isChangingScheduleMonth, setIsChangingScheduleMonth] = useState(false);
  // Mirrors isChangingScheduleMonth but read/written synchronously (state
  // updates don't land until the next render, so two taps inside the same
  // event-loop tick -- faster than a render -- would both see the old
  // isChangingScheduleMonth and both fire) -- this ref is the actual
  // re-entrancy guard; the state is just for disabling/animating the UI.
  const isChangingScheduleMonthRef = useRef(false);
  // Set alongside isChangingScheduleMonth, but only when goToScheduleMonth's
  // target is the SAME month already on screen (the Refresh button's case,
  // both current- and past-month) -- distinguishes that from an actual
  // Prev/Next month change, so the title row below can keep showing the
  // month name instead of swapping it for a spinner when nothing about
  // which month is displayed is actually changing.
  const [isRefreshingScheduleMonth, setIsRefreshingScheduleMonth] = useState(false);
  // Brief inline error for a failed month change -- the calendar already on
  // screen stays put (unlike scheduleIssue, which blocks the whole PIN
  // entry step), so this is its own flag rather than reusing that one.
  const [scheduleMonthNavError, setScheduleMonthNavError] = useState<string | null>(null);
  // Set when scheduleData on screen is the last cached snapshot rather than
  // a fresh live fetch (see submitSchedulePin's fallback below) -- drives
  // the stale banner + its own Refresh button in scheduleResult. Cleared by
  // any successful live fetch of the current month.
  const [scheduleIsStale, setScheduleIsStale] = useState(false);
  const [scheduleStaleAt, setScheduleStaleAt] = useState<number | null>(null);

  const showFeedback = (next: Feedback) => {
    if (feedbackTimerRef.current) clearTimeout(feedbackTimerRef.current);
    setFeedback(next);
    feedbackTimerRef.current = setTimeout(() => setFeedback(null), FEEDBACK_DURATION_MS);
  };

  const resetCheckin = () => {
    // Cleared here (not just overwritten by a later lookup) -- see
    // displayedPinRef's own comment: this is what stops a background
    // live-correction tied to this now-cleared screen from painting its
    // onBreak/onShiftToday/break-minutes data onto whatever's on screen by
    // the time it resolves (a later employee's lookup, or nothing at all).
    displayedPinRef.current = null;
    setPin('');
    setLookupName(null);
    setShiftChoices([]);
    setSelectedShift(null);
    setSelectedBreakDuration(null);
    setSpecialShiftOpen(false);
    setSpecialEndsNextDay(false);
    setSelection(null);
    setOnBreak(false);
    setAlreadyCheckedInToday(false);
    setOnShiftToday(false);
    setBreakMinutesRemaining(null);
    setBreakMinutesOver(null);
    setBreakMinutesIsEstimate(false);
    setBreakMinutesUsedTotal(null);
    setCurrentBreakStartedAt(null);
    setLookupIssue(null);
    setForcedOffline(false);
  };

  // Shared by the Cancel button (scheduleEntry), the Done button
  // (scheduleResult), and the idle timeout below -- a single superset reset
  // so all three paths leave the Schedule screens in the same clean state,
  // same reasoning as resetCheckin above.
  const resetSchedule = () => {
    // Invalidate any submitSchedulePin/goToScheduleMonth fetch still in
    // flight -- see scheduleRequestIdRef/scheduleMonthNavRequestIdRef above.
    scheduleRequestIdRef.current++;
    scheduleMonthNavRequestIdRef.current++;
    // Also free up goToScheduleMonth's own re-entrancy guard right away --
    // left stuck true otherwise if this fires (e.g. the idle timeout) while
    // a month-nav fetch is still in flight, which would silently no-op the
    // NEXT employee's own Prev/Next taps on a fresh schedule view until the
    // abandoned fetch eventually resolves on its own.
    isChangingScheduleMonthRef.current = false;
    setIsChangingScheduleMonth(false);
    setIsRefreshingScheduleMonth(false);
    // Same reasoning, for submitSchedulePin's own guard -- an abandoned PIN
    // lookup left this stuck true would lock the NEXT employee's keypad
    // (onScheduleKeyPress/the Keypad's disabled prop both gate on it) until
    // that abandoned fetch happened to resolve on its own.
    setIsLoadingSchedule(false);
    setMode('checkin');
    setSchedulePin('');
    setScheduleError(false);
    setScheduleIssue(null);
    setScheduleData(null);
    setShowAllowanceDetail(false);
    setShowUnpaidLeaveDetail(false);
    // Pre-existing gap, closed here since this is now the one shared reset
    // path: neither the old Cancel/Done handlers nor submitSchedulePin ever
    // cleared this, so a failed goToScheduleMonth's error banner for one
    // employee could still be showing by the time the NEXT employee's
    // schedule loads on this same shared kiosk.
    setScheduleMonthNavError(null);
    // Same cross-employee leak, for the calendar height measurements --
    // without this, an employee whose month happened to show the stale
    // banner (inflating aboveGridHeight) leaves that inflated value
    // sitting in state, so the NEXT employee's first scheduleResult render
    // computes cellHeight from stale numbers until onLayout corrects it a
    // frame later. Reset to the same seed values the useState calls start
    // from, not 0 -- 0 would itself be a wrong, if differently wrong,
    // number for that one frame.
    setAboveGridHeight(INITIAL_ABOVE_GRID_HEIGHT);
    setBelowGridHeight(INITIAL_BELOW_GRID_HEIGHT);
  };

  // Shared by both lookup paths (local-cache and live) below, so the
  // "empty list -> DEFAULT_SHIFT_CHOICES" fallback rule only lives in one
  // place.
  const applyShiftChoices = (shifts: string[]) => {
    setShiftChoices(shifts.length > 0 ? shifts : DEFAULT_SHIFT_CHOICES);
  };

  // Wraps setSelection so switching to/from IN always clears any
  // previously-picked shift -- OUT/OUT OT never use one (see onConfirm),
  // and re-selecting IN after that should make the employee pick again
  // rather than silently keep whatever was picked before switching away.
  // Same reasoning for BREAK_START's duration pick.
  const selectType = (next: Selection) => {
    setSelection(next);
    setSelectedShift(null);
    setSelectedBreakDuration(null);
    setSpecialShiftOpen(false);
  };

  // Applies a live kioskLookupPin response's server-authoritative
  // onBreak/onShift/onShiftToday fields to both React state and the
  // on-device markers (self-healing them) -- shared by lookupPin's own live
  // branch and the background reconciliation fired after a local-directory
  // hit, so this sequence can't drift between the two copies the way an
  // identical class of duplication already did once this session (see the
  // Thai OT eligibility formula's own history in Attendance.gs).
  //
  // setLocalCheckedInToday/clearLocalCheckedInToday are keyed off
  // onShiftToday, NOT onShift -- checkinState.ts's own marker is inherently
  // day-scoped ("did this PIN clock IN TODAY"), so writing it from the 48h
  // onShift would stamp TODAY's date onto a shift that's actually just
  // stale from yesterday, so this device's very next offline-fallback read
  // (tryLocalLookup) would wrongly say "checked in today" -- feeding a wrong
  // alreadyCheckedInToday default into the morning auto-select effect above
  // (pre-highlighting OUT, say, for someone the server would actually still
  // let clock IN). The IN button itself is never hidden/blocked by this
  // either way -- see the typeRow render below.
  // Shared by both places "break time left today" gets derived from a raw
  // totalUsedMinutes figure (applyServerBreakAndShiftState's online path,
  // tryLocalLookup's offline/local-hit path below) -- one implementation so
  // the remaining/over math can't drift between the two the way an
  // identical class of duplication already has elsewhere in this file (see
  // minutesOverBudget_'s own comment).
  const applyBreakMinutesDisplay = (totalUsedMinutes: number, isEstimate: boolean) => {
    setBreakMinutesRemaining(Math.max(0, DAILY_BREAK_BUDGET_MINUTES - totalUsedMinutes));
    setBreakMinutesOver(minutesOverBudget_(totalUsedMinutes) ?? null);
    setBreakMinutesIsEstimate(isEstimate);
    setBreakMinutesUsedTotal(totalUsedMinutes);
  };

  // totalMinutesUsedToday (added 2026-10-16): optional only because it's
  // threaded through from kioskLookupPin's response, which could in
  // principle be missing it on a stale cached client build mid-rollout --
  // every real call site today always has it. Deliberately does NOT also
  // call setConfirmedTotalMinutesToday here (unlike a real BREAK_END
  // success) -- real gap caught in review: a plain lookup's totalMinutesUsedToday
  // is computed purely from AttendanceLog, so if an earlier break round is
  // still sitting unflushed in this device's own offline queue, the live
  // server figure can be LOWER (stale) than what this device already knows
  // from its own not-yet-synced estimate -- writing it back as "confirmed"
  // here could overwrite a more-accurate local estimate with a less-accurate
  // one and mislabel it as authoritative. Only the dedicated BREAK_END
  // success paths (onConfirm, offlineQueue.ts's flushQueue) call
  // setConfirmedTotalMinutesToday, since THEIR totalMinutesUsedToday is
  // known to be the exact moment that specific round was accounted for.
  // Known accepted limitation, not fixed here: the exact same staleness can
  // briefly affect what's actually DISPLAYED too (not just the cache) --
  // this value is still shown as confirmed/non-estimate even in that
  // narrow window. Not guarded against (would need checking this device's
  // offline queue for a still-unsynced entry for this PIN, cross-module
  // complexity for a window that's normally seconds wide at most and
  // self-corrects on the very next successful sync or lookup).
  const applyServerBreakAndShiftState = (
    pin: string,
    onBreak: boolean,
    breakStartedAt: string | null,
    onShift: boolean,
    onShiftToday: boolean,
    totalMinutesUsedToday?: number
  ) => {
    // Persistence always runs, regardless of what's currently on screen --
    // these are per-PIN on-device markers (checkinState.ts/breakState.ts),
    // not screen state, and a stale/superseded correction for this PIN is
    // still correct data to self-heal that PIN's own local record with
    // (see displayedPinRef's own comment for the incident this matters for).
    setLocalOnBreak(pin, onBreak ? breakStartedAt : null);
    if (onShiftToday) setLocalCheckedInToday(pin);
    else clearLocalCheckedInToday(pin);
    // UI state, by contrast, must only apply while this PIN is still the
    // one actually on screen -- a background correction resolving after
    // the employee has already moved on (Confirmed, Cancelled, idle
    // timeout, or looked up someone else) must never paint onto whatever's
    // showing now.
    if (pin !== displayedPinRef.current) return;
    setOnBreak(onBreak);
    setCurrentBreakStartedAt(onBreak ? breakStartedAt : null);
    setAlreadyCheckedInToday(onShift);
    setOnShiftToday(onShiftToday);
    if (totalMinutesUsedToday != null) applyBreakMinutesDisplay(totalMinutesUsedToday, false);
  };

  // Opens the Special Shift panel with sensible defaults -- start "now"
  // (rounded to the nearest 15 min), end 8h later, auto-toggling to
  // Tomorrow if that 8h span crosses midnight. Fully adjustable afterward;
  // this is just a starting point so the sliders aren't parked at 0:00.
  const openSpecialShift = () => {
    const start = nowRoundedToStep_();
    const spanMinutes = 8 * 60;
    setSpecialStartMinutes(start);
    setSpecialEndMinutes((start + spanMinutes) % (24 * 60));
    setSpecialEndsNextDay(start + spanMinutes >= 24 * 60);
    setSelectedShift(null);
    setSpecialShiftOpen(true);
  };

  // Collapsing the panel via its own toggle (as opposed to switching away
  // from IN entirely, which selectType already handles) must ALSO clear
  // selectedShift -- otherwise the last-derived "Special H:MM-H:MM" string
  // stays live with no visible trace of it in the UI, and canConfirm/
  // onConfirm would silently submit that stale shift, or (offline) miss the
  // Special-specific "needs internet" guard entirely since that guard
  // itself keys off specialShiftOpen.
  const closeSpecialShift = () => {
    setSpecialShiftOpen(false);
    setSelectedShift(null);
  };

  // Shared by both halves of the shift-picker list (the 3 standard choices
  // and this employee's own ExtraShift ones, split by a divider -- see the
  // shiftGrid JSX below) so the two groups can never visually/behaviorally
  // drift apart from each other.
  const renderShiftButton = (s: string) => (
    <Pressable
      key={s}
      style={[styles.shiftButton, selectedShift === s && styles.shiftButtonSelected]}
      onPress={() => {
        closeSpecialShift(); // closeSpecialShift's own setSelectedShift(null) is superseded by this one, same batch
        setSelectedShift(s);
      }}
      disabled={isProcessing}
    >
      <Text style={[styles.shiftButtonText, selectedShift === s && styles.shiftButtonTextSelected]}>{s}</Text>
    </Pressable>
  );

  // Same-day end at or before the start time is almost certainly a mis-tap
  // (forgot to toggle to Tomorrow), not a real request for a zero/negative
  // -length shift -- blocked rather than silently wrapped to next day.
  const specialShiftInvalid = specialShiftOpen && !specialEndsNextDay && specialEndMinutes <= specialStartMinutes;

  // Keeps selectedShift (and therefore the existing canConfirm/onConfirm
  // plumbing, unchanged) in sync with the sliders -- see
  // isValidSpecialShiftSubmission_ (Attendance.gs) for the exact format this
  // must match.
  useEffect(() => {
    if (!specialShiftOpen) return;
    if (specialShiftInvalid) {
      setSelectedShift(null);
      return;
    }
    setSelectedShift(`Special ${minutesToClockLabel_(specialStartMinutes)}-${minutesToClockLabel_(specialEndMinutes)}`);
  }, [specialShiftOpen, specialStartMinutes, specialEndMinutes, specialShiftInvalid]);

  // Prime the audio session once so the first check-in chime isn't delayed.
  useEffect(() => {
    configureCheckinAudio();
  }, []);

  // showFeedback's own setTimeout (see above) was never cleared on unmount --
  // harmless most of the time, but this screen CAN unmount with one still
  // pending (a successful check-in's feedback card is still showing when
  // Admin -> exit PIN -> navigation.reset() tears this screen down), and the
  // timer firing after that calls setFeedback on an already-unmounted instance.
  useEffect(() => {
    return () => {
      if (feedbackTimerRef.current) clearTimeout(feedbackTimerRef.current);
    };
  }, []);

  // Shared kiosk: if someone looks themselves up and walks away without
  // confirming, don't leave their name on screen for the next person.
  // Inactivity-based (resets on every touch anywhere on screen, via
  // resetIdleTimer/onTouchStart below), not just a fixed delay from the
  // initial lookup -- a fixed delay from lookup meant someone genuinely
  // still using the screen (e.g. carefully adjusting the Special Shift
  // sliders) could get kicked back to the PIN screen mid-interaction just
  // because the total time added up, even though they never stopped
  // touching it.
  const idleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const resetIdleTimer = () => {
    if (idleTimerRef.current) clearTimeout(idleTimerRef.current);
    if (lookupName !== null) {
      idleTimerRef.current = setTimeout(resetCheckin, CONFIRM_TIMEOUT_MS);
    }
  };
  useEffect(() => {
    resetIdleTimer();
    return () => {
      if (idleTimerRef.current) clearTimeout(idleTimerRef.current);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lookupName]);

  // Same shared-kiosk reasoning as the idle timer above, but for the
  // Schedule screens (scheduleEntry/scheduleResult) -- previously these had
  // no timeout at all, so someone who opened their calendar and walked away
  // left it on screen indefinitely. onTouchStart/onTouchMove on those two
  // screens' own containers (see the mode === 'scheduleEntry'/'scheduleResult'
  // renders below) call this on every touch; it's a no-op whenever mode is
  // anything else, so it's safe to keep around even while this screen is
  // mounted but not currently showing Schedule.
  const scheduleIdleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const resetScheduleIdleTimer = () => {
    if (scheduleIdleTimerRef.current) clearTimeout(scheduleIdleTimerRef.current);
    if (mode === 'scheduleEntry' || mode === 'scheduleResult') {
      scheduleIdleTimerRef.current = setTimeout(resetSchedule, SCHEDULE_IDLE_TIMEOUT_MS);
    }
  };
  useEffect(() => {
    resetScheduleIdleTimer();
    return () => {
      if (scheduleIdleTimerRef.current) clearTimeout(scheduleIdleTimerRef.current);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode]);

  // Closes the Allowance/Unpaid Leave detail modals whenever the viewed
  // month or employee changes (Prev/Next paging, or a fresh PIN entry) --
  // without this, paging away from a month whose detail was left open
  // would carry that same itemized list over, now mislabeled under a
  // different month's total.
  useEffect(() => {
    setShowAllowanceDetail(false);
    setShowUnpaidLeaveDetail(false);
  }, [scheduleData?.year, scheduleData?.month, scheduleAuthPin]);

  // Pre-select IN during the morning arrival window and OUT once it's late
  // enough that nobody is realistically checking IN -- still fully
  // overridable (all three buttons stay tappable), this just saves the
  // common case an extra tap. Anything outside both windows is left
  // unselected, same as before this existed -- no reasonable default to
  // guess at mid-shift.
  useEffect(() => {
    if (lookupName === null) return;
    // While on break, Back from Break is the only button shown (IN/OUT/OUT
    // OT are hidden, see the render below) -- unlike the IN/OUT guess below,
    // there's no ambiguity about which action they want, so pre-select it
    // via selectType (not setSelection directly, so it also clears any
    // stale shift/duration pick from a previous selection) and let them
    // tap Confirm right away instead of having to tap the button first.
    if (onBreak) {
      selectType('BREAK_END');
      return;
    }
    const hour = new Date().getHours();
    // Deliberately alreadyCheckedInToday here, NOT onShiftToday -- this is
    // just a non-blocking convenience default (which button starts
    // highlighted), never a hard gate, so it doesn't need onShiftToday's
    // stricter guarantee. Real incident, 2026-10-02: using onShiftToday
    // here looked right in principle but broke in practice -- tryLocalLookup
    // (the common path; the directory refreshes every 30s while online, so
    // most lookups hit it) deliberately never sets onShiftToday at all
    // (see its own comment below), so it always read as its default `false`
    // regardless of true state. Every single re-lookup in the morning
    // window defaulted to IN, then the background reconciliation corrected
    // it a moment later (see lookupPin's local-hit branch below), producing
    // a visible "pops in, then vanishes" flicker on EVERY already-checked-in
    // re-lookup, not just the rare cross-device race that correction exists
    // for. alreadyCheckedInToday doesn't have this problem -- tryLocalLookup
    // DOES set it, from the already-accurate, already-day-bounded
    // getLocalCheckedInRecordToday local marker (checkinState.ts), whose own
    // doc comment already accepts being wrong here as "a minor annoyance, never
    // a block" -- exactly the tolerance this decision needs. The rarer
    // cross-device case (checked in on a different tablet, this one's local
    // marker doesn't know) can still flicker once this effect's own default
    // lands wrong -- harmless either way now, since re-selecting/confirming
    // IN just records another row rather than being rejected (see the
    // already_clocked_in removal, 2026-10-02, in client.ts's onShiftToday
    // comment). Also skips the IN default once this PIN already clocked IN
    // today, so looking the same PIN up again later in the same morning
    // window doesn't re-default to IN even though they already tapped it --
    // the IN button itself stays visible either way (never hidden, see the
    // typeRow render below), this only decides which button starts
    // pre-selected.
    //
    // No afternoon/evening OUT default (removed -- some employees take
    // their break around the same hour this used to fire at; a distracted
    // tap on an already-selected OUT could clock them out entirely when
    // they only meant to start a break). Only the morning IN default
    // remains; every other case leaves nothing pre-selected.
    if (hour >= AUTO_IN_START_HOUR && hour < AUTO_IN_END_HOUR && !alreadyCheckedInToday) setSelection('IN');
  }, [lookupName, onBreak]);

  // Keeps the mid-break "if you come back now" line (see
  // currentBreakStartedAt's own comment) moving while someone lingers on the
  // confirm screen -- 15s is plenty for a whole-minute figure, and the
  // interval only exists while that line can actually be showing.
  useEffect(() => {
    if (!lookupName || !onBreak || !currentBreakStartedAt) return;
    const id = setInterval(() => setBreakNowTick((t) => t + 1), 15000);
    return () => clearInterval(id);
  }, [lookupName, onBreak, currentBreakStartedAt]);

  // Falls back to the on-device PIN->Name->shifts copy (see
  // employeeDirectory) when there's truly no way to reach the server --
  // returns whether a match was found.
  const tryLocalLookup = async (value: string): Promise<boolean> => {
    const local = await lookupPinLocally(value);
    if (!local) return false;
    // Both reads resolved BEFORE any state is set (not sequential awaits
    // interleaved with setLookupName) -- otherwise lookupName would commit
    // and re-render (the auto-select effect below is keyed on it) one tick
    // before alreadyCheckedInToday's own await resolves, so that effect
    // could fire once against a stale "not checked in yet" default and
    // never get a second chance to correct itself. Setting everything
    // together here lands it all in the same render instead.
    const [{ trusted: hasFreshBreakRecord, onBreak: onBreakNow, startedAt: localBreakStartedAt }, { hasRecord: hasLocalCheckinRecordToday, checkedIn: checkedInNow }] = await Promise.all([
      getTrustedLocalBreakState(value),
      getLocalCheckedInRecordToday(value)
    ]);
    setLookupName(local.name);
    displayedPinRef.current = value; // see its own comment -- marks this PIN as the one a later background correction is allowed to paint UI state for
    applyShiftChoices(local.shifts);
    // Real incident, 2026-10-06 (Kahana): a plain `local.onBreak ||
    // onBreakNow` OR -- added 2026-10-05 for the cross-branch Start Break
    // fix -- let the directory (org-wide, refreshed only every ~30s) win
    // even when THIS device had just correctly cleared its own marker
    // moments earlier (a real Back from Break, right here, right before
    // this same lookup): the directory hadn't caught up yet, so its stale
    // onBreak=true got OR'd back in and Back from Break reappeared for an
    // employee who'd already genuinely ended their break. Fixed by giving
    // this device's OWN record priority whenever it's trusted
    // (getTrustedLocalBreakState) -- only fall back to the directory when
    // this device never confirmed anything about this PIN itself (the
    // genuine first-ever-cross-branch-lookup case the 2026-10-05 fix was
    // actually for).
    //
    // Same-day follow-up: trusted used to mean "confirmed within the last
    // LOCAL_TRUST_WINDOW_MS", which let the exact same bug recur once that
    // window elapsed while still offline (the directory, equally unable to
    // refresh offline, was still showing the stale pre-action value) --
    // the business requirement is that this device's own confirmed state
    // must show the right button with or without server access, forever,
    // not just for a couple minutes. getTrustedLocalBreakState now trusts a
    // real local confirmation unconditionally and keeps the bounded window
    // only for a directory-adopted guess (see breakState.ts's comments on
    // 'confirmed' vs 'adopted') -- so hasFreshBreakRecord is true exactly
    // when this device actually knows, not just "knew recently". Still
    // just a convenience default either way, never a hard gate -- the
    // background reconciliation below still runs and corrects it from the
    // live server answer whenever one's reachable.
    const onBreakResolved = hasFreshBreakRecord ? onBreakNow : local.onBreak;
    setOnBreak(onBreakResolved);
    // Start time follows whichever source onBreakResolved itself came from,
    // so the "if you come back now" line can never pair one source's onBreak
    // with the other's start time. Null (no line) when the directory says on
    // break but never sent a start time -- better no projection than one
    // measured from a made-up "now".
    setCurrentBreakStartedAt(onBreakResolved ? (hasFreshBreakRecord ? localBreakStartedAt : local.breakStartedAt) ?? null : null);
    if (!hasFreshBreakRecord) {
      // This device never confirmed anything about this PIN itself --
      // adopt the directory's answer now (tagged 'adopted', not
      // 'confirmed' -- see adoptDirectoryBreakState), so a LATER lookup on
      // this same device (even a cross-branch one) trusts itself correctly
      // instead of re-consulting a directory that might have gone stale by
      // then. Derived from local.onBreak directly (not re-inferred from
      // local.breakStartedAt) with a "now" fallback for startedAt --
      // bulkShiftBreakState_ (Attendance.gs) never actually sends
      // onBreak=true with a null breakStartedAt, but this doesn't silently
      // assume that invariant holds forever either. Not awaited, same
      // best-effort convention as every other local-cache write here.
      adoptDirectoryBreakState(value, local.onBreak ? local.breakStartedAt || new Date().toISOString() : null);
    }
    // Same structural fix as the break-state one above, lower stakes: a
    // plain `local.onShift || checkedInNow` OR let a stale cross-branch
    // directory onShift=true win even right after a genuine OUT on THIS
    // device correctly cleared checkedInNow to false (clearLocalCheckedInToday
    // used to delete the key instead of recording the clear -- see
    // checkinState.ts's own comment). Only ever a VISIBILITY bug (this
    // marker gates whether the Break button shows, never an actual action --
    // a wrongly-shown button still gets rejected server-side with
    // already_clocked_out), so it was lower priority than the break-state
    // fix, but the same priority rule applies: trust this device's own
    // record for today whenever it has one (checked in OR explicitly
    // cleared), and fall back to the directory only when this device never
    // heard anything about this PIN today at all (the genuine first-ever-
    // cross-branch-lookup case).
    setAlreadyCheckedInToday(hasLocalCheckinRecordToday ? checkedInNow : local.onShift);
    // Deliberately NOT setOnShiftToday(checkedInNow) here, unlike
    // alreadyCheckedInToday just above -- checkedInNow is THIS device's own
    // local marker, which checkinState.ts's own doc comment says can be
    // stale-true (e.g. IN'd on this tablet, OUT'd on a different one, this
    // device never saw it) with "never a block on actually clocking in" as
    // the explicit invariant. The IN button itself is never hidden/blocked
    // by onShiftToday either way (see the typeRow render below) -- its only
    // remaining job is keeping the local day-scoped "checked in today"
    // marker (setLocalCheckedInToday/clearLocalCheckedInToday) accurate,
    // see applyServerBreakAndShiftState -- but a stale-true value here would
    // still wrongly write that marker from this device's own guess instead
    // of leaving it to the server-authoritative live lookup, so it's left
    // false here and the background reconciliation (see lookupPin's
    // local-hit branch below) sets it correctly from the live server answer
    // within moments whenever one's reachable.

    // Break-minutes display intentionally comes LAST, after every
    // synchronous-batch state setter above -- real regression caught in
    // review: this used to sit in the middle of that batch (between
    // onBreak and alreadyCheckedInToday), and its own awaits
    // (seedFromDirectoryIfUnknown, getTodayTotalMinutes) reintroduced the
    // exact "stale default, never corrected" race this function's own
    // opening comment says was already fixed by setting everything
    // together in one render -- alreadyCheckedInToday/onShiftToday landing
    // a tick late fed a stale default into the auto-select-IN effect
    // (keyed on [lookupName, onBreak], not alreadyCheckedInToday, so it
    // never got a second chance to correct itself), risking a real
    // duplicate IN row once accepted (the already_clocked_in server guard
    // that used to catch this was removed 2026-10-02). Moving this block
    // after that batch is complete fixes it -- a break-minutes figure
    // landing one render late is cosmetic, unlike onBreak/alreadyCheckedInToday.
    if (local.totalMinutesUsedToday != null) {
      // AWAITED (unlike this file's other best-effort local-cache writes)
      // specifically so the getTodayTotalMinutes read just below is
      // guaranteed to see whatever this seed call just wrote, not a stale
      // pre-seed value from a race between the two.
      await seedFromDirectoryIfUnknown(value, local.totalMinutesUsedToday);
    }
    const localTotalMinutesToday = await getTodayTotalMinutes(value);
    // Guarded the same way applyServerBreakAndShiftState's own UI setters
    // are -- these two awaits widen the window for a Cancel/idle-timeout to
    // land first (resetCheckin clears displayedPinRef), and without this
    // check that stale resolution would otherwise paint a just-cancelled
    // session's break-minutes figures back onto a screen that's already
    // moved on (masked today only by breakStatusRow's own lookupName!==null
    // render guard, not actually prevented).
    if (value === displayedPinRef.current) applyBreakMinutesDisplay(localTotalMinutesToday, true);
    return true;
  };

  const lookupPin = async (value: string) => {
    // Set synchronously as the very first thing, and only ever cleared in
    // the `finally` below -- covers the ENTIRE lookup, including the local
    // on-device check below, not just the live network call. Without this,
    // onPinKeyPress's `if (isLookingUp) return;` guard didn't actually
    // block anything during the tryLocalLookup await (isLookingUp used to
    // only flip true right before the network call), so a stray extra
    // keypad tap while that AsyncStorage read was still in flight could
    // grow `pin` past 4 digits -- the on-screen name would still be right
    // (driven by this function's own captured `value`), but Confirm later
    // submits using the corrupted, now-longer `pin` state instead.
    //
    // Also self-guards (unlike relying solely on onPinKeyPress's check) --
    // the "Try Again" button on a failed lookup calls this directly with no
    // disabled state of its own, so without this a bounced double-tap there
    // could fire two overlapping lookups and let whichever happened to
    // resolve last (not necessarily the more current one) win.
    if (isLookingUpRef.current) return;
    isLookingUpRef.current = true;
    setIsLookingUp(true);
    lookupGenerationRef.current += 1;
    const myGeneration = lookupGenerationRef.current;
    try {
      if (!isConnected) {
        if (await tryLocalLookup(value)) return;
        await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
        showFeedback({
          kind: 'error',
          message: 'Code not recognized offline. Connect to the internet and try again.\nออฟไลน์อยู่ ไม่พบรหัสนี้ กรุณาเชื่อมต่ออินเทอร์เน็ตแล้วลองใหม่'
        });
        setPin('');
        return;
      }

      // Always try the on-device PIN directory first -- instant, no network
      // wait either way, and it's what tells a wrong/mistyped code apart
      // instantly instead of leaving the employee waiting on a round trip just
      // to find out. The local PIN directory refreshes every 30s while
      // connected (see useOfflineSync), so a miss here is rare (mistyped code,
      // or someone whose PIN was generated/changed in roughly the last 30
      // seconds) -- falls through to the live lookup below for that case,
      // which is what actually tells a mistyped code apart from a merely-stale
      // cache. During a peak window (see PEAK_OFFLINE_WINDOWS above) a local
      // hit also locks the whole visit to skip the network entirely at
      // Confirm; outside peak, a local hit still shows the name immediately
      // but Confirm goes on to try the network normally, same as before.
      // isPeak is read BEFORE the await (not after), so a submission right at
      // a window's edge is judged by the clock at PIN-submission time, not
      // whatever moment the AsyncStorage read happens to finish at.
      const isPeak = isPeakOfflineWindowNow();
      if (await tryLocalLookup(value)) {
        setForcedOffline(isPeak);
        // A local-directory hit means the live call below (the one carrying
        // server-authoritative onBreak/breakStartedAt) never runs -- and a
        // local hit is the COMMON case, not the rare one, since the
        // directory refreshes every 30s while connected. Without this, the
        // whole point of reconciling onBreak against the server on every
        // live lookup (see the comment on the live branch below) would
        // almost never actually happen, and a stale on-device break marker
        // would keep going uncorrected exactly like the incident this was
        // built to fix. Fired in the background (not awaited) so it can't
        // slow down the instant local response; skipped during a peak
        // window since that's a deliberate "skip the network entirely"
        // window (see PEAK_OFFLINE_WINDOWS), and any failure is silently
        // ignored -- the local guess already showing is a reasonable
        // fallback, same as before this existed.
        if (!isPeak) {
          kioskLookupPin(value)
            .then((res) => {
              // Superseded by a newer lookup (same PIN re-entered, or a
              // different one) -- applying this now would overwrite state
              // that lookup already set more recently.
              if (lookupGenerationRef.current !== myGeneration) return;
              if (res.success) {
                // Used to also clear a just-picked IN selection here when
                // res.onShiftToday came back true (the morning auto-select
                // effect below may have defaulted to IN against a stale
                // local-hit, and a genuinely-already-on-shift employee's IN
                // would otherwise get rejected server-side) -- removed
                // 2026-10-02 along with the already_clocked_in guard it was
                // pre-empting. Re-selecting/confirming IN now just records
                // another row rather than being rejected, so there's nothing
                // left to clear it for; see client.ts's own comment on
                // onShiftToday for the full history.
                applyServerBreakAndShiftState(value, res.onBreak, res.breakStartedAt, res.onShift, res.onShiftToday, res.totalMinutesUsedToday);
              }
            })
            .catch(() => {});
        }
        return;
      }
      setForcedOffline(false);

      setLookupIssue(null);
      const res = await kioskLookupPin(value);

      if (res.success) {
        setLookupName(res.name);
        displayedPinRef.current = value; // see its own comment
        applyShiftChoices(res.shifts);
        // Server-authoritative now (res.onShift/onBreak/breakStartedAt --
        // see client.ts/handleKioskLookupPin_), not the on-device markers
        // this used to trust unconditionally. Also written back into those
        // local markers so they self-heal here instead of staying wrong
        // indefinitely if they'd drifted -- onBreak: a BREAK_END that
        // silently never reached the server (see queueOffline's BREAK_END
        // branch); onShift: checked in on a DIFFERENT tablet, whose local
        // marker this device's own storage never knew about.
        applyServerBreakAndShiftState(value, res.onBreak, res.breakStartedAt, res.onShift, res.onShiftToday, res.totalMinutesUsedToday);
      } else if (res.error === 'timeout' || res.error === 'network_error') {
        // Connection dropped mid-request -- try the local copy again in case
        // the directory refreshed in the meantime (see useOfflineSync).
        if (await tryLocalLookup(value)) return;
        await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
        setLookupIssue(res.message);
      } else {
        await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
        showFeedback({ kind: 'error', message: res.message });
        setPin('');
      }
    } finally {
      isLookingUpRef.current = false;
      setIsLookingUp(false);
    }
  };

  const onPinKeyPress = (key: string) => {
    if (isLookingUpRef.current) return;
    setLookupIssue(null);
    if (key === 'back') return setPin((p) => p.slice(0, -1));
    if (key === 'clear') return setPin('');

    const next = pin + key;
    setPin(next);
    if (next.length === PIN_LENGTH) lookupPin(next);
  };

  // Saves locally and treats it as a success from the employee's point of
  // view -- useOfflineSync drains this queue automatically once the
  // connection comes back, no separate "sync now" step for anyone to remember.
  // branch/shift are passed in rather than re-read here -- both call sites
  // below already have them in hand (onConfirm reads them once up front),
  // so redoing that work on every network-failure fallback would be pure
  // waste.
  const queueOffline = async (
    type: 'IN' | 'OUT' | 'BREAK_START' | 'BREAK_END',
    ot: boolean,
    branch: string | null,
    shift: string | null,
    breakDurationMinutes: number | undefined,
    specialShiftSpansNextDay: boolean | undefined,
    // When the employee tapped Confirm (see onConfirm) -- used for the queued
    // record AND every local marker/estimate/feedback below, so all of them
    // agree with the time that eventually lands on the server instead of
    // drifting by however long the failed live attempt took first.
    tappedAt: string
  ) => {
    const name = lookupName ?? '';
    const currentPin = pin; // captured before resetCheckin below clears it -- setLocalOnBreak needs the real PIN
    // Computed BEFORE enqueueCheckin (not after) so the session's own
    // minutes can be stored ON the queued entry itself (breakSessionMinutes)
    // -- flushQueue needs that exact figure later to precisely undo this
    // entry's contribution to the estimate if it's ever permanently rejected
    // (see offlineQueue.ts). Absent startedAt (no reliable local start time)
    // means no session-minutes estimate at all, same as before.
    let breakSessionMinutes: number | undefined;
    if (type === 'BREAK_END') {
      const startedAt = await getLocalBreakStartedAt(currentPin);
      if (startedAt) {
        const rawMinutes = Math.round((new Date(tappedAt).getTime() - new Date(startedAt).getTime()) / 60000);
        // BREAK_WALK_DISCOUNT_MINUTES applied here, once, before this value
        // flows anywhere else (enqueueCheckin's stored entry, the undo-on-
        // rejection path in offlineQueue.ts, and addEstimatedOfflineBreakMinutes
        // below) -- discounting once at the source keeps all three
        // automatically consistent with each other, same reasoning
        // discountedBreakMinutes_ documents server-side.
        breakSessionMinutes = Math.max(0, rawMinutes - BREAK_WALK_DISCOUNT_MINUTES);
      }
    }
    const result = await enqueueCheckin(pin, type, ot, branch, shift, breakDurationMinutes, breakSessionMinutes, specialShiftSpansNextDay, tappedAt, name);
    if (!result.success) {
      // Could not actually persist this locally (e.g. device storage full
      // or corrupted) -- must never show the "saved offline" success below
      // when nothing was actually written, since there'd be nothing left
      // to sync later. Retrying is unlikely to help on its own if storage
      // itself is the problem, so this points the employee at an admin
      // instead of just letting them tap Confirm again into the same wall.
      //
      // BREAK_END gets its own, more urgent message: this specific failure
      // is exactly what caused a real incident -- the break was never
      // recorded anywhere (not synced, not queued), the on-device "on
      // break" marker is left untouched (correctly, since the break really
      // isn't over), but a generic "tell your admin" banner reads as a
      // routine save hiccup, not "you are still on break and losing budget
      // time right now." Telling them to look themselves up again
      // immediately actually works, since the marker being untouched means
      // the next attempt starts from the correct state.
      resetCheckin();
      await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
      showFeedback({
        kind: 'error',
        message:
          type === 'BREAK_END'
            ? 'Could not end your break on this device. You are still marked ON BREAK -- look yourself up again right away and try Back from Break once more.\nไม่สามารถบันทึกการหยุดพักได้ คุณยังอยู่ในสถานะพักอยู่ กรุณากดรหัสของคุณใหม่แล้วกด "หยุดพัก" อีกครั้งทันที'
            : 'Could not save your check-in on this device. Please tell your admin.\nบันทึกข้อมูลบนเครื่องนี้ไม่ได้ กรุณาแจ้งแอดมิน'
      });
      return;
    }
    resetCheckin();
    if (type === 'BREAK_START') {
      // Best-effort local marker (with a start timestamp, not just a
      // boolean) so the offline lookup fallback (see tryLocalLookup) knows
      // to show "Back from Break", AND so a later offline Back from Break
      // can estimate this session's own duration (see breakMinutesCache.ts).
      // Not awaited -- it already swallows its own errors internally and
      // has no correctness reason to delay the tap-to-feedback path.
      setLocalOnBreak(currentPin, tappedAt);
      playBreakStartSound();
      await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      showFeedback({ kind: 'break', type, name, timestamp: tappedAt, durationMinutes: breakDurationMinutes, queued: true });
      return;
    }
    if (type === 'BREAK_END') {
      setLocalOnBreak(currentPin, null);
      // breakSessionMinutes (computed above, before enqueueCheckin) is
      // undefined when there was no reliable local start time -- no
      // estimate shown at all in that case, rather than guessing from
      // nothing. addEstimatedOfflineBreakMinutes returns the new running
      // total directly, so no second AsyncStorage read is needed here.
      let estimatedRemainingMinutes: number | undefined;
      let estimatedOverMinutes: number | undefined;
      if (breakSessionMinutes != null) {
        const totalUsed = await addEstimatedOfflineBreakMinutes(currentPin, breakSessionMinutes);
        estimatedRemainingMinutes = Math.max(0, DAILY_BREAK_BUDGET_MINUTES - totalUsed);
        estimatedOverMinutes = minutesOverBudget_(totalUsed);
      }
      playBreakEndSound();
      await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      showFeedback({ kind: 'break', type, name, timestamp: tappedAt, estimatedRemainingMinutes, estimatedOverMinutes, queued: true });
      return;
    }
    if (type === 'OUT') {
      // Same reasoning as the online OUT path above -- a clock-out ends any
      // in-progress break server-side, so clear the local marker too.
      setLocalOnBreak(currentPin, null);
      // Also clear "checked in today" -- otherwise the Break button (gated
      // on alreadyCheckedInToday || onBreak) would keep showing for the
      // rest of the day after a real clock-out, letting the employee tap
      // Start Break into a guaranteed already_clocked_out rejection from
      // recordBreak_ instead of never seeing the button at all.
      clearLocalCheckedInToday(currentPin);
    }
    if (type === 'IN') {
      // Best-effort marker so the morning auto-select doesn't default to IN
      // again on a later lookup this same day (see checkinState.ts). Not
      // awaited, same convention as every other local-cache write here.
      setLocalCheckedInToday(currentPin);
      playCheckinSound();
    } else {
      playCheckoutSound();
    }
    await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
    showFeedback({ kind: 'success', type, name, timestamp: tappedAt, queued: true });
  };

  const onConfirm = async () => {
    if (!selection) return;
    // The real tap time, taken before any await/network call below -- see
    // queueOffline/enqueueCheckin's tappedAt. Only used if this tap ends up
    // queued; a live success records the server's own time as before.
    const tappedAt = new Date().toISOString();

    if (selection === 'BREAK_START' || selection === 'BREAK_END') {
      if (selection === 'BREAK_START' && !selectedBreakDuration) return;
      if (isConfirmingRef.current) return;
      isConfirmingRef.current = true; // same synchronous-guard reasoning as the IN/OUT path below
      setIsProcessing(true);
      const breakType = selection;
      const breakDuration = breakType === 'BREAK_START' ? selectedBreakDuration ?? undefined : undefined;
      try {
        if (!isConnected || forcedOffline) {
          await queueOffline(breakType, false, null, null, breakDuration, undefined, tappedAt);
          return;
        }

        const currentPin = pin; // captured before resetCheckin below clears it -- setLocalOnBreak needs the real PIN
        const res = await kioskBreak(pin, breakType, breakDuration);

        if (res.success) {
          resetCheckin();
          // Keeps the on-device marker correct after an ONLINE success too
          // -- otherwise the next lookup (see lookupPin's live branch above)
          // reads a stale marker and shows the wrong button label. Not
          // awaited -- same reasoning as queueOffline's own calls.
          setLocalOnBreak(currentPin, res.type === 'BREAK_START' ? res.timestamp : null);
          if (res.type === 'BREAK_END' && res.totalMinutesUsedToday != null) {
            // Ground truth known -- keep the offline-estimate cache
            // (breakMinutesCache.ts) correct even when this tap itself was
            // online, so a LATER offline break's estimate starts from an
            // accurate baseline instead of drifting from whatever was there
            // before. Not awaited, same reasoning as every cache write here.
            setConfirmedTotalMinutesToday(currentPin, res.totalMinutesUsedToday);
          }
          if (res.type === 'BREAK_START') {
            playBreakStartSound();
          } else {
            playBreakEndSound();
          }
          // Wrapped locally -- the break itself already succeeded (resetCheckin
          // and the local-marker writes above already ran), so a haptics
          // failure here (a device/platform quirk) must never fall through to
          // the catch below and show "something went wrong" for an action
          // that actually went right.
          try {
            await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
          } catch {}
          showFeedback({
            kind: 'break',
            type: res.type,
            name: res.name,
            timestamp: res.timestamp,
            durationMinutes: res.durationMinutes,
            remainingMinutes: res.remainingMinutes,
            // res.totalMinutesUsedToday is the unclamped total (see
            // client.ts's own comment) -- only set when it actually exceeds
            // the budget, same "absent means not applicable" convention as
            // every other optional Feedback field.
            overMinutes: res.totalMinutesUsedToday != null ? minutesOverBudget_(res.totalMinutesUsedToday) : undefined
          });
        } else if (res.error === 'timeout' || res.error === 'network_error') {
          await queueOffline(breakType, false, null, null, breakDuration, undefined, tappedAt);
        } else {
          // Includes not_clocked_in/already_clocked_out/already_on_break/not_on_break
          // -- the server's actual enforcement of "only after IN, before OUT"
          // (see recordBreak_) -- shown as a normal error, same as any other
          // rejected tap on this screen.
          resetCheckin();
          await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
          showFeedback({ kind: 'error', message: res.message });
        }
      } catch (err) {
        // Previously uncaught -- an exception anywhere after kioskBreak/
        // queueOffline resolves (e.g. inside queueOffline itself, or one of
        // the local-cache writes) would skip resetCheckin/local-state
        // cleanup entirely, silently leaving the screen (and the on-device
        // break marker) in whatever partial state existed at the moment it
        // threw. No way to know from here whether the action actually
        // reached the server, so this can't safely claim success OR
        // failure -- just get the shared kiosk back to a usable state and
        // tell them to check by looking themselves up again, same spirit as
        // the BREAK_END enqueue-failure message above.
        console.warn('onConfirm break exception:', err);
        resetCheckin();
        await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
        showFeedback({
          kind: 'error',
          message:
            'Something went wrong. Look yourself up again to check your real status before continuing.\nเกิดข้อผิดพลาด กรุณากดรหัสของคุณใหม่เพื่อตรวจสอบสถานะจริงก่อนทำต่อ'
        });
      } finally {
        isConfirmingRef.current = false;
        setIsProcessing(false);
      }
      return;
    }

    const type = selection === 'IN' ? 'IN' : 'OUT';
    const ot = selection === 'OUT_OT';
    // OUT never carries a shift (the picker only shows for IN, see the
    // render below) -- defensive guard here too in case this ever gets
    // called some other way, matching the Confirm button's own disabled
    // condition rather than trusting it alone.
    if (type === 'IN' && !selectedShift) return;
    if (isConfirmingRef.current) return;
    // Set synchronously, before any await -- state (isProcessing) doesn't
    // land until the next render, so a fast double-tap could otherwise have
    // both calls still read isConfirmingRef.current/isProcessing as false
    // through the getDeviceBranch() gap below and both go on to submit,
    // producing a duplicate IN/OUT record. isProcessing itself only drives
    // the UI (disabling/animating Confirm); this ref is the actual guard.
    isConfirmingRef.current = true;
    setIsProcessing(true);
    try {
      const shift = type === 'IN' ? selectedShift : null;
      const branch = await getDeviceBranch();
      // Computed once, used at every call site below (the already-offline
      // queueOffline, the live kioskCheckin, and the dropped-mid-request
      // queueOffline fallback) -- type/specialShiftOpen/specialEndsNextDay
      // are all stable for the rest of this onConfirm invocation, so
      // recomputing this same ternary three times independently would just
      // be three copies that could silently drift apart later.
      const specialShiftSpansNextDay = type === 'IN' && specialShiftOpen ? specialEndsNextDay : undefined;

      if (!isConnected || forcedOffline) {
        // Special Shift used to need a live server round trip -- deliberately
        // NOT wired into the offline queue (see openSpecialShift/
        // specialShiftOpen), on the reasoning that a genuinely rare, ad-hoc
        // action didn't justify extending enqueueCheckin's payload shape and
        // the sync/replay path just for this. Real incident, 2026-10-06: that
        // reasoning only held for THIS branch (offline from the very start,
        // caught here) -- the OTHER fallback below (a live attempt that drops
        // mid-request) had no equivalent guard at all, and silently queued the
        // Special shift string anyway with no field to carry its
        // next-day-span flag, so it synced with the string surviving but
        // recordOfflineSyncedAttendance_ unable to recognize it as Special
        // (never on the employee's own shiftChoicesFor_ list, by design) --
        // Late/OT silently computed against the wrong fallback shift instead.
        // Rather than extend that narrower guard to also cover this branch
        // (which would just make both branches equally restrictive), the
        // queue itself was extended instead (specialShiftSpansNextDay, see
        // QueuedCheckin/kioskSyncOffline) so Special Shift now queues and
        // syncs correctly from either branch, same as any other shift.
        await queueOffline(type, ot, branch, shift, undefined, specialShiftSpansNextDay, tappedAt);
        return;
      }

      const currentPin = pin; // captured before resetCheckin below clears it -- setLocalOnBreak needs the real PIN
      const res = await kioskCheckin(pin, type, ot, branch, shift ?? undefined, specialShiftSpansNextDay);

      if (res.success) {
        resetCheckin();
        if (res.type === 'OUT') {
          // A clock-out always ends any in-progress break server-side (see
          // currentShiftBreakState_'s clockedOut check) -- keep the
          // on-device marker in sync so a stale "Back from Break" doesn't
          // linger into tomorrow's first lookup for this PIN. Not awaited --
          // same reasoning as queueOffline's own calls.
          setLocalOnBreak(currentPin, null);
          // Also clear "checked in today" -- otherwise the Break button
          // (gated on alreadyCheckedInToday || onBreak) would keep showing
          // for the rest of the day after a real clock-out, letting the
          // employee tap Start Break into a guaranteed already_clocked_out
          // rejection from recordBreak_ instead of never seeing the button
          // at all -- same fix as the offline path in queueOffline above.
          clearLocalCheckedInToday(currentPin);
        }
        if (res.type === 'IN') {
          // Best-effort marker so the morning auto-select doesn't default to
          // IN again on a later lookup this same day (see checkinState.ts).
          // Not awaited, same convention as every other local-cache write.
          setLocalCheckedInToday(currentPin);
          playCheckinSound();
        } else {
          playCheckoutSound();
        }
        // Same reasoning as the BREAK_START/BREAK_END branch above -- the
        // IN/OUT itself already succeeded, so a haptics failure must not be
        // mistaken by the catch below for the check-in itself failing.
        try {
          await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
        } catch {}
        showFeedback({ kind: 'success', type: res.type, name: res.name, timestamp: res.timestamp, late: res.late, ot: res.ot });
      } else if (res.error === 'timeout' || res.error === 'network_error') {
        // Connection dropped mid-request -- queue it rather than making them
        // retry manually. specialShiftSpansNextDay (computed once above)
        // threaded through same as the already-offline branch -- this
        // fallback is the one that actually caused the real 2026-10-06
        // incident, since it had no Special-Shift handling at all before
        // this fix.
        await queueOffline(type, ot, branch, shift, undefined, specialShiftSpansNextDay, tappedAt);
      } else {
        resetCheckin();
        await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
        showFeedback({ kind: 'error', message: res.message });
      }
    } catch (err) {
      // Same reasoning as the BREAK_START/BREAK_END branch's own catch above
      // -- an exception after kioskCheckin/queueOffline resolves (e.g. one of
      // the local-cache writes at lines 986-999 above) would otherwise skip
      // resetCheckin entirely, leaving the screen stuck with no success/error
      // feedback and no way for the employee to tell whether their IN/OUT
      // actually reached the server.
      console.warn('onConfirm checkin exception:', err);
      resetCheckin();
      await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
      showFeedback({
        kind: 'error',
        message:
          'Something went wrong. Look yourself up again to check your real status before continuing.\nเกิดข้อผิดพลาด กรุณากดรหัสของคุณใหม่เพื่อตรวจสอบสถานะจริงก่อนทำต่อ'
      });
    } finally {
      isConfirmingRef.current = false;
      setIsProcessing(false);
    }
  };

  const submitExitPin = async (value: string) => {
    if (isVerifyingExitRef.current) return; // self-guard, same reasoning as lookupPin above -- don't rely solely on the caller checking first
    // Set synchronously before the network await (same reasoning as
    // lookupPin/onConfirm above) -- verifyKioskExitPin has no local
    // fallback and uses the full 15s REQUEST_TIMEOUT_MS, so without this
    // the keypad stayed fully tappable and gave no feedback for up to 15s,
    // letting a re-entered PIN fire a second concurrent verify call.
    const requestId = ++exitRequestIdRef.current;
    isVerifyingExitRef.current = true;
    setIsVerifyingExit(true);
    try {
      const res = await verifyKioskExitPin(value);
      // Superseded by Cancel (which bumps exitRequestIdRef itself) -- don't
      // unlock/navigate out from under whatever's on screen now.
      if (exitRequestIdRef.current !== requestId) return;
      if (res.success) {
        await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
        // Re-check -- Cancel could have fired during the Haptics await just above.
        if (exitRequestIdRef.current !== requestId) return;
        setMode('checkin');
        setExitPin('');
        await setKioskLocked(false);
        if (exitRequestIdRef.current !== requestId) return;
        // Kiosk may be the stack's initial route (see RootNavigator, used to
        // survive the app being killed while locked), in which case there's no
        // previous screen for goBack() to return to -- reset explicitly instead.
        navigation.reset({ index: 0, routes: [{ name: 'Admin' }] });
      } else {
        await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
        if (exitRequestIdRef.current !== requestId) return;
        setExitError(true);
        setExitPin('');
        setTimeout(() => setExitError(false), ERROR_FLASH_DURATION_MS);
      }
    } finally {
      // Only clear the guard/spinner if THIS request is still the current
      // one -- otherwise a stale request's finally (e.g. one Cancel already
      // superseded) would clobber a newer submit's still-legitimately-in-
      // flight state. Covers the whole function, not just the network call
      // -- otherwise the keypad was briefly unguarded again during the
      // awaited Haptics/AsyncStorage calls above, right up until
      // navigation.reset actually unmounts this screen.
      if (exitRequestIdRef.current === requestId) {
        isVerifyingExitRef.current = false;
        setIsVerifyingExit(false);
      }
    }
  };

  const onExitKeyPress = (key: string) => {
    if (isVerifyingExitRef.current) return;
    if (key === 'back') return setExitPin((p) => p.slice(0, -1));
    if (key === 'clear') return setExitPin('');

    const next = exitPin + key;
    setExitPin(next);
    if (next.length === PIN_LENGTH) submitExitPin(next);
  };

  const submitSchedulePin = async (value: string) => {
    if (!isConnected) {
      setScheduleError(true);
      setSchedulePin('');
      setTimeout(() => setScheduleError(false), ERROR_FLASH_DURATION_MS);
      return;
    }

    // Captured synchronously before the network await below -- same
    // staleness-guard pattern as submitExitPin's own exitRequestIdRef.
    const requestId = ++scheduleRequestIdRef.current;
    setScheduleIssue(null);
    setIsLoadingSchedule(true);
    const res = await kioskMyAttendance(value);
    // Checked BEFORE clearing isLoadingSchedule (not after) -- same
    // reasoning as goToScheduleMonth's own ordering fix for
    // isChangingScheduleMonthRef: a newer submitSchedulePin call could have
    // started and set isLoadingSchedule true for ITSELF during this fetch's
    // await (resetSchedule already clears it synchronously the moment a
    // reset happens, so a stale call skipping this is never left stuck true).
    if (scheduleRequestIdRef.current !== requestId) return;
    setIsLoadingSchedule(false);

    if (res.success) {
      setSchedulePin('');
      await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      if (scheduleRequestIdRef.current !== requestId) return; // re-check -- resetSchedule could have fired during the Haptics await just above
      setScheduleAuthPin(value);
      // lateCount/overCount/allowanceTotal/daysWorked defensively coalesced
      // to 0 here -- same reasoning as kioskLookupPin's
      // totalMinutesUsedToday?: number above: the app/backend deploy
      // independently (CLAUDE.md), so a freshly-released APK can briefly
      // talk to a backend that hasn't been redeployed with these fields yet,
      // and these 4 are NOT optional in CachedMonth (unlike that field) --
      // without this, a `res` missing them during that window would crash
      // later on scheduleData.allowanceTotal.toLocaleString() rather than
      // just rendering "0 day(s)"/"฿0" until the backend catches up.
      // Spreading `res` (not re-listing every field by hand) is what
      // setScheduleData(cached) below already does for the exact same
      // reason -- one place that could silently miss a field instead of
      // several copies that could drift.
      const safeResult = { ...res, daysWorked: res.daysWorked ?? 0, lateCount: res.lateCount ?? 0, overCount: res.overCount ?? 0, allowanceTotal: res.allowanceTotal ?? 0 };
      setScheduleData(safeResult);
      setScheduleIsStale(false);
      setScheduleStaleAt(null);
      // A fresh live fetch landing here (first entry, or the stale banner's
      // own Refresh) proves the server is reachable now, so any leftover
      // "No connection, try again" banner from an earlier failed Prev/Next
      // tap (goToScheduleMonth's own scheduleMonthNavError) no longer
      // applies -- same reasoning goToScheduleMonth already applies to
      // scheduleIsStale on its own successful fetches.
      setScheduleMonthNavError(null);
      setMode('scheduleResult');
      // Fire-and-forget: pulls up to a year of history in the background so
      // paging Prev/Next lands on an instant local cache hit for most
      // months instead of a live round trip every single tap (see
      // goToScheduleMonth). Never awaited -- the screen above is already
      // showing the current month and shouldn't wait on this.
      syncScheduleHistory(value);
      // Refreshes the fallback used below the next time a live fetch fails
      // for this PIN. Fire-and-forget, same reasoning as syncScheduleHistory.
      cacheCurrentScheduleSnapshot(value, safeResult);
    } else if (res.error === 'timeout' || res.error === 'network_error') {
      // Connection dropped, or the backend was just slow/cold this moment --
      // rather than leaving the employee stuck on a bare error screen, fall
      // back to whatever current-month snapshot was last fetched
      // successfully for this PIN (if any), clearly labeled as possibly
      // outdated (see the stale banner in scheduleResult).
      const cached = await getCurrentScheduleSnapshot(value);
      if (scheduleRequestIdRef.current !== requestId) return; // superseded by resetSchedule while this cache read was in flight
      // Only usable if it's still describing the actual current month --
      // otherwise (e.g. the device was offline across a month rollover) it
      // would display last month's calendar mislabeled as just "possibly
      // outdated" rather than being the wrong month entirely.
      const nowForCache = new Date();
      const cachedIsCurrentMonth =
        cached && cached.year === nowForCache.getFullYear() && cached.month === nowForCache.getMonth() + 1;
      // Not re-verified against a live name the way goToScheduleMonth's own
      // cache read is (there's nothing live to compare against here -- the
      // fetch that would have confirmed the name is exactly what just
      // failed). Same inherent limitation as the offline PIN-lookup
      // fallback elsewhere in this screen: a PIN reassigned to a new
      // employee right before a network hiccup could briefly show the
      // previous employee's cached schedule. Error haptic (not Success) on
      // purpose -- this is a degraded fallback, not a real success, and the
      // stale banner plus the employee's own name on screen are the tell.
      if (cached && cachedIsCurrentMonth) {
        setSchedulePin('');
        await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
        if (scheduleRequestIdRef.current !== requestId) return; // re-check -- resetSchedule could have fired during the Haptics await just above
        setScheduleAuthPin(value);
        setScheduleData(cached);
        setScheduleIsStale(true);
        setScheduleStaleAt(cached.fetchedAt);
        setMode('scheduleResult');
        syncScheduleHistory(value);
        return;
      }
      // No fallback available (first-ever lookup on this device, or the
      // cache write above never landed) -- offer a retry instead of just
      // flashing an error, same as before this fallback existed.
      await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
      if (scheduleRequestIdRef.current !== requestId) return;
      setScheduleIssue(res.message);
    } else {
      setSchedulePin('');
      await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
      if (scheduleRequestIdRef.current !== requestId) return;
      setScheduleError(true);
      setTimeout(() => setScheduleError(false), ERROR_FLASH_DURATION_MS);
    }
  };

  // Pulls up to a year of history in one background call right after PIN
  // entry (see submitSchedulePin) and caches every month it gets back, so
  // goToScheduleMonth below can serve most Prev/Next taps from disk instead
  // of a live request. Never shows an error on screen if this fails (no
  // connection, timeout, whatever) -- it's a nice-to-have background sync,
  // not something the employee is waiting on; a tap that lands on a month
  // this didn't reach just falls back to fetching that one month live.
  // Skips whichever returned month is still the CURRENT one (matching the
  // never-cache-current rule goToScheduleMonth reads by) -- caching it here
  // would freeze in whatever partial days it has as of right now, and once
  // the calendar rolls into next month that snapshot looks like a normal
  // past month and would otherwise get trusted forever with no re-sync.
  const syncScheduleHistory = async (pin: string) => {
    const res = await kioskMyAttendanceBulk(pin);
    if (!res.success) return;
    const now = new Date();
    // Same deploy-skew coalescing as submitSchedulePin/goToScheduleMonth's
    // safeResult -- `name` still has to be injected from the outer `res`
    // (each month entry in the bulk response doesn't carry its own name),
    // so this can't just spread `res` the way those two do.
    const writes = res.months
      .filter((m) => !(m.year === now.getFullYear() && m.month === now.getMonth() + 1))
      .map((m) => cacheScheduleMonth(pin, { ...m, name: res.name, daysWorked: m.daysWorked ?? 0, lateCount: m.lateCount ?? 0, overCount: m.overCount ?? 0, allowanceTotal: m.allowanceTotal ?? 0 }));
    await Promise.all(writes);
  };

  // Pages the calendar already on screen to a different month, reusing the
  // PIN from the original lookup -- no re-entry, no leaving scheduleResult.
  // Always one step at a time (prev/next), so there's never a reason to
  // reach for year/month directly.
  const goToScheduleMonth = async (year: number, month: number, force: boolean = false) => {
    if (isChangingScheduleMonthRef.current) return;
    // Set synchronously, before any await below -- otherwise a fast
    // double-tap could both read this as still false (neither call has
    // reached the line that flips it yet) and both fall through, e.g. both
    // missing the cache and firing duplicate live requests for the same month.
    isChangingScheduleMonthRef.current = true;
    setScheduleMonthNavError(null);
    // Same staleness-guard pattern as submitSchedulePin's own use of its own
    // scheduleRequestIdRef (a SEPARATE counter -- see scheduleMonthNavRequestIdRef's
    // own comment above for why) -- a resetSchedule (Cancel/Done/the
    // Schedule idle timeout) firing while this month-nav fetch is still in
    // flight must not let its result land on screen after the employee has
    // already left scheduleResult.
    const requestId = ++scheduleMonthNavRequestIdRef.current;

    // The current month changes all day (people are still clocking in/out),
    // so it's never served from cache -- only a genuinely past month, which
    // syncScheduleHistory may have already fetched.
    const now = new Date();
    const isCurrentMonth = year === now.getFullYear() && month === now.getMonth() + 1;
    // force (the new Refresh button's past-month path) skips this whole
    // cache-read branch on purpose -- it exists specifically to bypass a
    // cache that might be outdated (an admin backdated/recomputed this
    // month after syncScheduleHistory last wrote it), so honoring a cache
    // hit here would defeat the one thing the button is for.
    if (!isCurrentMonth && !force) {
      const cached = await getCachedScheduleMonth(scheduleAuthPin, year, month);
      // Staleness here means resetSchedule (or a newer goToScheduleMonth
      // call, which bumps this same ref) already ran and is the one
      // responsible for isChangingScheduleMonthRef/isChangingScheduleMonth
      // now -- this abandoned call must leave both alone rather than
      // clearing them itself, or it could clobber a genuinely-in-flight
      // NEWER request's own guard (e.g. employee B's) if that newer call
      // happens to have started in the meantime.
      if (scheduleMonthNavRequestIdRef.current !== requestId) return;
      // A cache miss/mismatch below falls through to the live fetch further
      // down, which still needs this ref held true the whole time --
      // otherwise a second tap landing in this exact window (cache read
      // resolved, live fetch not yet started) would pass the
      // top-of-function re-entrancy guard and fire a duplicate concurrent
      // request for the same month, precisely what this ref exists to
      // prevent (see the comment where it's set above). Only the matching
      // cache-hit branch just below actually clears it.
      // A KioskPIN can end up reassigned to a different employee over time;
      // the name on the cached entry is compared against the name already
      // showing on screen (itself always from a fresh, never-cached fetch)
      // so a stale cache left over from whoever held this PIN before never
      // gets shown as if it were the current employee's own history.
      if (cached && cached.name === scheduleData?.name) {
        isChangingScheduleMonthRef.current = false;
        setScheduleData(cached);
        setScheduleIsStale(false);
        setScheduleStaleAt(null);
        return;
      }
    }

    if (!isConnected) {
      isChangingScheduleMonthRef.current = false;
      await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
      if (scheduleMonthNavRequestIdRef.current !== requestId) return;
      setScheduleMonthNavError('No connection. Check your internet and try again.');
      return;
    }
    setIsChangingScheduleMonth(true);
    // scheduleData here is still whatever was on screen when this call was
    // made (the month label hasn't changed yet) -- a Refresh-button tap
    // always targets that same year/month, whereas Prev/Next always targets
    // a different one, so this comparison is exactly "was this a refresh".
    if (scheduleData && scheduleData.year === year && scheduleData.month === month) {
      setIsRefreshingScheduleMonth(true);
    }
    const res = await kioskMyAttendance(scheduleAuthPin, year, month);
    // Checked BEFORE clearing the ref/state below (not after, unlike the
    // original unconditional clear this replaced) -- a newer goToScheduleMonth
    // call could have started and set isChangingScheduleMonthRef true for
    // ITSELF during this fetch's await, and this now-stale call resolving
    // late must not clear that out from under it. Whichever call IS still
    // current owns clearing these.
    if (scheduleMonthNavRequestIdRef.current !== requestId) return;
    isChangingScheduleMonthRef.current = false;
    setIsChangingScheduleMonth(false);
    setIsRefreshingScheduleMonth(false);

    if (res.success) {
      // See submitSchedulePin's identical safeResult comment -- same
      // deploy-skew guard, same reason to spread `res` once here instead of
      // re-listing every field twice below.
      const safeResult = { ...res, daysWorked: res.daysWorked ?? 0, lateCount: res.lateCount ?? 0, overCount: res.overCount ?? 0, allowanceTotal: res.allowanceTotal ?? 0 };
      setScheduleData(safeResult);
      // Any successful live fetch here -- past month or current -- proves
      // the server is reachable right now, so whatever stale-fallback
      // banner might still be up from an earlier failed load no longer applies.
      setScheduleIsStale(false);
      setScheduleStaleAt(null);
      if (isCurrentMonth) {
        cacheCurrentScheduleSnapshot(scheduleAuthPin, safeResult);
      } else {
        // Without this, a force=true refresh (the new Refresh button, past-
        // month path) would fetch correct fresh data and show it once, but
        // leave the OLD cache entry on disk untouched -- the very next
        // Prev/Next tap away and back to this same month would hit that
        // untouched cache (the name-match branch above) and silently
        // revert to the stale numbers this refresh was just used to fix.
        // Also covers the plain cache-miss live fetch just above (force
        // left false) -- that path never wrote this month's cache either,
        // so a cache miss would otherwise go live every single time instead
        // of being filled in for next time.
        cacheScheduleMonth(scheduleAuthPin, safeResult);
      }
    } else {
      await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
      if (scheduleMonthNavRequestIdRef.current !== requestId) return;
      setScheduleMonthNavError(res.message);
    }
  };

  const goToPreviousScheduleMonth = () => {
    if (!scheduleData) return;
    const isJanuary = scheduleData.month === 1;
    goToScheduleMonth(isJanuary ? scheduleData.year - 1 : scheduleData.year, isJanuary ? 12 : scheduleData.month - 1);
  };

  const goToNextScheduleMonth = () => {
    if (!scheduleData) return;
    const isDecember = scheduleData.month === 12;
    goToScheduleMonth(isDecember ? scheduleData.year + 1 : scheduleData.year, isDecember ? 1 : scheduleData.month + 1);
  };

  // Next is disabled once the calendar reaches the current month -- nothing
  // beyond that has happened yet.
  const now_ = new Date();
  const isAtCurrentScheduleMonth =
    !scheduleData || (scheduleData.year === now_.getFullYear() && scheduleData.month === now_.getMonth() + 1);

  // Persistent Refresh button on scheduleResult (added 2026-12-03, in
  // addition to the stale banner's own Refresh above, which only ever
  // appears after a FAILED live fetch) -- lets an employee force a reload
  // of whatever month is on screen at will, since a PAST month is served
  // from syncScheduleHistory's once-a-login/once-a-day cache and can go
  // stale if an admin backdates or recomputes that month afterward.
  // Always routed through goToScheduleMonth, not submitSchedulePin -- a
  // first version called submitSchedulePin for the current month (the same
  // function the stale banner's own Refresh button uses), but that also
  // re-fires syncScheduleHistory (a full 12-month bulk re-sync) on every
  // single tap, which this button has no need for since it only ever
  // touches one month. goToScheduleMonth already treats the current month
  // as "always live, never cached" on its own (see isCurrentMonth below),
  // so force=true only actually changes anything for a past month -- it's
  // passed unconditionally here anyway since it's harmless for the current
  // month and keeps this call site simple.
  const refreshScheduleMonth = () => {
    if (!scheduleData || isLoadingSchedule || isChangingScheduleMonth) return;
    goToScheduleMonth(scheduleData.year, scheduleData.month, true);
  };

  const onScheduleKeyPress = (key: string) => {
    if (isLoadingSchedule) return;
    setScheduleIssue(null);
    if (key === 'back') return setSchedulePin((p) => p.slice(0, -1));
    if (key === 'clear') return setSchedulePin('');

    const next = schedulePin + key;
    setSchedulePin(next);
    if (next.length === PIN_LENGTH) submitSchedulePin(next);
  };

  if (mode === 'exit') {
    return (
      <LinearGradient
        colors={['#ffffff', EXIT_ACCENT_BG]}
        start={GRADIENT_START}
        end={GRADIENT_END}
        locations={GRADIENT_LOCATIONS}
        style={styles.container}
      >
        <Text style={[styles.title, styles.titleDanger]}>
          Admin Exit PIN{'\n'}
          <Text style={styles.thaiMedium}>รหัสออกจากโหมด Kiosk</Text>
        </Text>
        <Text style={styles.subtitleDanger}>
          This leaves Kiosk Mode — not for check-in{'\n'}
          <Text style={styles.thaiSmall}>ใช้สำหรับออกจากโหมด Kiosk เท่านั้น ไม่ใช่การเข้างาน</Text>
        </Text>

        <View style={[styles.badge, styles.badgeDanger]}>
          <Text style={styles.badgeGlyph}>🔒</Text>
        </View>

        <Dots length={PIN_LENGTH} filled={exitPin.length} error={exitError} danger />
        <Keypad onPress={onExitKeyPress} disabled={isVerifyingExit} danger />
        {isVerifyingExit && (
          <View style={styles.checkingRow}>
            <ActivityIndicator color={EXIT_ACCENT_DARK} />
            <Text style={styles.checkingText}>Checking... / กำลังตรวจสอบ...</Text>
          </View>
        )}
        {exitError && !isVerifyingExit && <Text style={styles.errorText}>Incorrect PIN / รหัสไม่ถูกต้อง</Text>}
        <Pressable
          style={[styles.cornerButton, styles.cornerButtonExit]}
          onPress={() => {
            // Invalidate whatever submitExitPin call may still be in
            // flight (see exitRequestIdRef above) and clear the
            // guard/spinner right away, rather than waiting on that
            // request's own `finally` -- otherwise re-opening this screen
            // before the stale request resolves would show a "Checking..."
            // spinner the admin never triggered and an unresponsive keypad.
            exitRequestIdRef.current++;
            isVerifyingExitRef.current = false;
            setIsVerifyingExit(false);
            setExitError(false); // a pending error flash from the cancelled attempt shouldn't resurface on the next visit to this screen
            setMode('checkin');
            setExitPin('');
          }}
        >
          <Text style={styles.cornerButtonTextExit}>Cancel / ยกเลิก</Text>
        </Pressable>
      </LinearGradient>
    );
  }

  if (mode === 'scheduleEntry') {
    return (
      <LinearGradient
        colors={['#ffffff', SCHEDULE_ACCENT_BG]}
        start={GRADIENT_START}
        end={GRADIENT_END}
        locations={GRADIENT_LOCATIONS}
        style={styles.container}
        onTouchStart={resetScheduleIdleTimer}
        onTouchMove={resetScheduleIdleTimer}
      >
        <Text style={[styles.title, styles.titleDark]}>
          Enter Your Code to View Schedule{'\n'}
          <Text style={styles.thaiMedium}>กรอกรหัสเพื่อดูตารางงาน</Text>
        </Text>

        <View style={[styles.badge, styles.badgeSchedule]}>
          <Text style={styles.badgeGlyph}>🗓️</Text>
        </View>

        <Dots length={PIN_LENGTH} filled={schedulePin.length} error={scheduleError} schedule />
        <Keypad onPress={onScheduleKeyPress} disabled={isLoadingSchedule} schedule />
        {scheduleError && <Text style={styles.errorText}>Code not recognized / ไม่พบรหัสนี้</Text>}

        {isLoadingSchedule && (
          <View style={styles.checkingRow}>
            <ActivityIndicator color={SCHEDULE_ACCENT_DARK} />
            <Text style={styles.checkingText}>Loading... / กำลังโหลด...</Text>
          </View>
        )}

        {scheduleIssue && !isLoadingSchedule && (
          <View style={styles.retryBox}>
            <Text style={styles.retryMessage}>{scheduleIssue}</Text>
            <Pressable style={styles.retryButton} onPress={() => submitSchedulePin(schedulePin)}>
              <Text style={styles.retryButtonText}>Try Again / ลองอีกครั้ง</Text>
            </Pressable>
          </View>
        )}
        <Pressable style={[styles.cornerButton, styles.cornerButtonSchedule]} onPress={resetSchedule}>
          <Text style={styles.cornerButtonTextSchedule}>Cancel / ยกเลิก</Text>
        </Pressable>
      </LinearGradient>
    );
  }

  if (mode === 'scheduleResult' && scheduleData) {
    const weeks = buildCalendarWeeks(scheduleData.year, scheduleData.month, scheduleData.days);
    // Real remaining space (measured window height, minus what the status/
    // nav bar insets and the container's own padding actually take, minus
    // the two onLayout-measured chrome blocks below), divided by however
    // many weeks THIS month actually has (4, 5, or 6) -- see
    // MIN_CELL_HEIGHT's own comment for why this replaced a hand-estimated
    // fixed budget. (styles.container.padding as number) * 2, not a second
    // hardcoded "48" -- reads container's own real padding instead of a
    // copy that could drift from it if that style ever changes. Floor at
    // MIN_CELL_HEIGHT rather than letting a bad measurement (or a
    // genuinely very tall stale-banner/legend/translation combination)
    // produce an unreadably short cell.
    const containerVerticalPadding = (styles.container.padding as number) * 2;
    const availableForGrid =
      windowHeight - safeAreaInsets.top - safeAreaInsets.bottom - containerVerticalPadding - aboveGridHeight - belowGridHeight;
    const cellHeight = Math.max(MIN_CELL_HEIGHT, availableForGrid / weeks.length);
    const hasAllowanceDetail = (scheduleData.allowanceDetail?.length ?? 0) > 0;
    // Unpaid Leave now lives in its own tap-to-expand box paired with Days
    // Worked (see renderMyScheduleMergedStatBox's call below), not as a
    // hint line stealing Special Allowance's own "Tap for details" slot --
    // an earlier version of this screen did that instead; redesigned
    // 2026-11-14 after live feedback asked for Unpaid Leave to sit next to
    // Days Worked, day-count visible always, the Baht total only on tap
    // (same reasoning hasAllowanceDetail already follows for Allowance).
    const hasUnpaidLeaveDetail = (scheduleData.unpaidLeaveDetail?.length ?? 0) > 0;
    // Shared by both detail popups (Allowance, Unpaid Leave) below -- same
    // subtitle, computed once rather than twice.
    const monthYearSubtitle = `${MONTH_NAMES[scheduleData.month - 1]} ${scheduleData.year}`;

    return (
      <LinearGradient
        colors={['#ffffff', SCHEDULE_ACCENT_BG]}
        start={GRADIENT_START}
        end={GRADIENT_END}
        locations={GRADIENT_LOCATIONS}
        style={styles.container}
        onTouchStart={resetScheduleIdleTimer}
        onTouchMove={resetScheduleIdleTimer}
      >
        {/* Whole screen scrolls (added 2026-10-20), not just the calendar
            grid on its own -- cellHeight is computed from a REAL on-device
            measurement (aboveGridHeight/belowGridHeight, via onLayout
            below), but this stays as the safety net regardless: if that
            measurement is ever off (a translation/stale-banner combination
            this exact device hasn't been tested with), this is what keeps
            the Done button reachable by scrolling down to it instead of
            silently pushed off a fixed, non-scrolling screen. Same pattern
            the "Hi, {name}" check-in branch already uses (checkinScroll/
            checkinScrollContent) for the identical reason. The calendar's
            own grid is a plain View, not a nested ScrollView -- two
            vertical scrollers nested inside each other fight over drag
            gestures in RN, so this outer one is the screen's only
            scroller. */}
        <ScrollView
          style={styles.scheduleResultScroll}
          contentContainerStyle={styles.scheduleResultScrollContent}
          showsVerticalScrollIndicator={false}
          onScrollBeginDrag={resetScheduleIdleTimer}
          onScroll={resetScheduleIdleTimer}
          scrollEventThrottle={32}
        >
        {/* Measures everything above the calendar grid (title through the
            weekday header row, error/stale banner included when shown) so
            cellHeight above can subtract this real height instead of a
            guess -- see MIN_CELL_HEIGHT's own comment. width:'100%' so
            this wrapper doesn't itself affect the horizontal layout of
            what's inside it (a plain View defaults to shrink-to-content
            width, which these children -- several full-width rows --
            already override individually, but setting it here too avoids
            depending on that). */}
        <View style={{ width: '100%' }} onLayout={(e: LayoutChangeEvent) => setAboveGridHeight(e.nativeEvent.layout.height)}>
        <View style={styles.scheduleTitleRow}>
          <Text style={[styles.title, styles.titleDark, styles.scheduleTitleText]}>{scheduleData.name}</Text>
          <Pressable
            style={[
              styles.scheduleRefreshButton,
              (isLoadingSchedule || isChangingScheduleMonth) && styles.scheduleRefreshButtonBusy
            ]}
            disabled={isLoadingSchedule || isChangingScheduleMonth}
            onPress={refreshScheduleMonth}
          >
            {/* Fixed-size slot (same height as the label's lineHeight, and the
                pill's own minWidth) so swapping the label for the spinner
                never resizes the pill -- a width/height change here would
                nudge the centered name beside it sideways on every tap. */}
            <View style={styles.scheduleRefreshLabelSlot}>
              {isLoadingSchedule || isChangingScheduleMonth ? (
                <ActivityIndicator color="#FFFFFF" size="small" />
              ) : (
                <Text style={styles.scheduleRefreshLabel}>Refresh</Text>
              )}
            </View>
          </Pressable>
        </View>
        <View style={styles.monthNavRow}>
          <Pressable
            style={styles.monthNavButton}
            disabled={isChangingScheduleMonth}
            onPress={goToPreviousScheduleMonth}
          >
            <Text style={styles.monthNavArrow}>‹</Text>
          </Pressable>
          {isChangingScheduleMonth && !isRefreshingScheduleMonth ? (
            // Only swapped for a spinner on an actual Prev/Next month change --
            // a Refresh-button tap targets the month already showing, so the
            // name itself isn't going anywhere and shouldn't flicker out.
            <ActivityIndicator color={SCHEDULE_ACCENT_DARK} style={styles.monthNavLoading} />
          ) : (
            <Text style={styles.subtitleDark}>
              {MONTH_NAMES[scheduleData.month - 1]} {scheduleData.year}
            </Text>
          )}
          <Pressable
            style={[styles.monthNavButton, isAtCurrentScheduleMonth && styles.monthNavButtonDisabled]}
            disabled={isChangingScheduleMonth || isAtCurrentScheduleMonth}
            onPress={goToNextScheduleMonth}
          >
            <Text style={[styles.monthNavArrow, isAtCurrentScheduleMonth && styles.monthNavArrowDisabled]}>›</Text>
          </Pressable>
        </View>
        {scheduleMonthNavError && <Text style={styles.errorText}>{scheduleMonthNavError}</Text>}

        {scheduleIsStale && (
          <View style={styles.staleBanner}>
            <Text style={styles.staleBannerText}>
              {scheduleStaleAt
                ? `Showing data from ${new Date(scheduleStaleAt).toLocaleTimeString()} — could not reach the server just now.`
                : 'Showing saved data — could not reach the server just now.'}
            </Text>
            {/* No button of its own anymore -- the persistent Refresh pill
                beside the employee's name does the same thing (current
                month: the same submitSchedulePin call this banner's button
                used to make), and showing two Refresh buttons at once in
                this state was a known wart. */}
          </View>
        )}

        <View style={styles.calendarWeekRow}>
          {WEEKDAY_HEADERS.map((h, i) => (
            <Text
              key={i}
              style={[styles.calendarHeaderCell, i === SATURDAY_COLUMN_INDEX && styles.calendarCellSaturday, i === SUNDAY_COLUMN_INDEX && styles.calendarCellSunday]}
            >
              {h}
            </Text>
          ))}
        </View>
        </View>
        {/* Plain View, not its own ScrollView (changed 2026-10-20 alongside
            the new outer scheduleResultScroll above) -- nesting two
            vertical scrollers meant this one and the outer screen fought
            over drag gestures; the outer ScrollView is now the screen's
            only scroller, and cellHeight (measured remaining space /
            weeks.length, see its own comment above) is what keeps this
            grid's total height constant and small enough that it was
            never the thing needing its own
            scroll in the first place. */}
        <View style={styles.calendarWrap}>
          {weeks.map((week, wi) => (
            <View key={wi} style={styles.calendarWeekRow}>
              {week.map((cell, ci) => {
                // Holiday and anything containing "Leave" (Leave, Half Day
                // Leave, a future Sick Leave, ...) get their own tint so
                // they read at a glance -- matched on the note text itself,
                // not a fixed list, so a new Leave-type option picks up the
                // same red without a code change; anything else generic
                // (a future non-Leave, non-Holiday label) keeps the neutral
                // calendarCellWorked treatment.
                const isHoliday = cell && cell.entry && cell.entry.note === 'Holiday';
                const isLeave = cell && cell.entry && cell.entry.note && cell.entry.note.indexOf('Leave') !== -1;
                return (
                <View
                  key={ci}
                  style={[
                    styles.calendarCell,
                    { height: cellHeight },
                    !cell && styles.calendarCellBlank,
                    cell && cell.entry && styles.calendarCellWorked,
                    cell && ci === SATURDAY_COLUMN_INDEX && styles.calendarCellSaturday,
                    cell && ci === SUNDAY_COLUMN_INDEX && styles.calendarCellSunday,
                    isHoliday && styles.calendarCellHoliday,
                    isLeave && styles.calendarCellLeave
                  ]}
                >
                  {cell && (
                    <>
                      <Text style={styles.calendarDayNum}>{cell.day}</Text>
                      {cell.entry && cell.entry.note ? (
                        <Text
                          style={[styles.calendarNote, isHoliday && styles.calendarNoteHoliday, isLeave && styles.calendarNoteLeave]}
                          numberOfLines={2}
                        >
                          {cell.entry.note}
                        </Text>
                      ) : (
                        cell.entry && (
                          <>
                            <Text style={styles.calendarTime}>{cell.entry.timeIn || '--:--'}</Text>
                            <Text style={styles.calendarTime}>{cell.entry.timeOut || '--:--'}</Text>
                            {(cell.entry.late || cell.entry.ot || cell.entry.overBreak) && (
                              <View style={styles.calendarDotsRow}>
                                {cell.entry.late && <View style={[styles.calendarDot, styles.calendarDotLate]} />}
                                {/* Just a flag, no amount shown (unlike OT) --
                                    the employee asked specifically not to see
                                    how many minutes over, only that they were
                                    over. Real (undiscounted) breakMinutes vs
                                    DAILY_BREAK_BUDGET_MINUTES -- see
                                    ScheduleDay's own comment in client.ts. */}
                                {cell.entry.overBreak && <View style={[styles.calendarDot, styles.calendarDotOverBreak]} />}
                                {cell.entry.ot && (
                                  // The actual OT amount, not just a dot (added
                                  // 2026-10-07) -- unit comes from scheduleData.otUnit
                                  // (a per-EMPLOYEE fact, same for every day this
                                  // month), never inferred from which of
                                  // otMinutes/otQuarters happens to be nonzero on
                                  // THIS day -- see ScheduleDay's own comment in
                                  // client.ts for why that distinction matters.
                                  // numberOfLines={1}, same overflow guard
                                  // calendarNote already uses below -- OTMaxMinutes
                                  // (Employees sheet) has no upper-bound validation
                                  // anywhere server-side, so an outlier value (a
                                  // typo, or JP_OT_CAP_MINUTES raised later) must
                                  // never wrap and distort this cell's layout.
                                  <Text style={styles.calendarOtAmount} numberOfLines={1}>
                                    {scheduleData.otUnit === 'minutes' ? cell.entry.otMinutes : cell.entry.otQuarters}
                                    {scheduleData.otUnit === 'minutes' ? 'm' : 'q'}
                                  </Text>
                                )}
                              </View>
                            )}
                          </>
                        )
                      )}
                    </>
                  )}
                </View>
                );
              })}
            </View>
          ))}
        </View>

        {/* Measures everything below the calendar grid (legend through
            Done button) -- same reasoning as the aboveGridHeight wrapper
            above. The Allowance detail Modal sits inside this wrapper's
            JSX too (between the stats grid and Done button), but
            harmlessly -- a Modal renders in its own native layer
            regardless of where it's declared in the tree, so it never
            contributes to this View's measured layout height either way. */}
        <View style={{ width: '100%' }} onLayout={(e: LayoutChangeEvent) => setBelowGridHeight(e.nativeEvent.layout.height)}>
        <View style={styles.calendarLegend}>
          <View style={styles.legendItem}>
            <View style={[styles.calendarDot, styles.calendarDotLate]} />
            <Text style={styles.legendText}>Late</Text>
          </View>
          <View style={styles.legendItem}>
            <View style={[styles.calendarDot, styles.calendarDotOverBreak]} />
            <Text style={styles.legendText}>Over Break</Text>
          </View>
          <View style={styles.legendItem}>
            {/* A plain color swatch, same as Late's -- NOT a sample number
                (a real incident, 2026-10-07: an earlier version of this
                showed a hardcoded "+45m"/"+2q" example here, which read as
                if it were real data and confused the one month-total figure
                actually on screen, e.g. "36 min" total next to a legend
                claiming "45m"). The real amount is only ever shown on the
                day that actually earned it (see the cell render above) and
                in the month-total line below -- never invented here. */}
            <View style={[styles.calendarDot, styles.calendarDotOt]} />
            <Text style={styles.legendText}>OT</Text>
          </View>
        </View>

        {/* Month totals, always labeled the same way regardless of value --
            shown even when 0 (see ScheduleDay/kioskMyAttendance's own
            comments in client.ts for why OT specifically can't just be
            inferred from whichever total is nonzero; Days Worked/Late/Over
            Break/Allowance are plain counts with no such ambiguity, but
            kept unconditionally visible too, for the same "always the same
            4 boxes" consistency). Split into a small label + a big,
            prominent number per box (2026-10-08, real feedback on the
            original single OT line -- a plain-sized sentence read as body
            text, not a highlight) rather than enlarging a whole sentence,
            which would look oversized for a label this long. 2x2 grid
            (2026-10-20, added Late/Over Break/Allowance alongside OT) --
            4 full-width stacked rows instead would add 3 extra rows'
            worth of height here, which (being inside the belowGridHeight
            measurement above) directly shrinks cellHeight for every month;
            a 2x2 grid keeps that cost to 1 extra row instead of 3.
            Reordered + Days Worked added 2026-11-03 (sample approved by the
            user first, see the "My Schedule Stat Grid" mockup) -- until now
            an employee had no way to see how many days they'd actually
            worked this month anywhere on the Kiosk. Late/Over Break folded
            into one merged box (renderMyScheduleMergedStatBox) to make room
            for it without growing past 2x2. Days Worked's own box became a
            second merged one, paired with Unpaid Leave, 2026-11-14 -- see
            hasUnpaidLeaveDetail's own comment above. */}
        <View style={styles.statsGrid}>
          {/* Pressable only when there's a day list to actually show --
              unpaidLeaveDetail is optional (older cached data, or a brief
              deploy-skew window, same reasoning allowanceDetail's own
              comment in client.ts gives) and a month with zero Unpaid
              Leave has nothing to expand into either way, so this falls
              back to the same plain, non-interactive merged box Late &
              Over Break already is. The popup (below) shows which dates
              and the Baht total; this box itself only ever shows the day
              count, never money, so nothing here needs the adjustsFontSizeToFit
              defense the old hint-line design needed. */}
          {renderMyScheduleMergedStatBox(
            'Days Worked & Unpaid Leave / วันทำงานกับวันลาไม่รับเงิน',
            `${scheduleData.daysWorked} day${scheduleData.daysWorked === 1 ? '' : 's'}`, 'Days Worked', ACCENT_DARK,
            String(scheduleData.unpaidLeaveDays ?? 0), 'Unpaid Leave', LATE_RED,
            hasUnpaidLeaveDetail ? () => setShowUnpaidLeaveDetail(true) : undefined
          )}
          {renderMyScheduleStatBox(
            'Total OT / OT รวม',
            scheduleData.otUnit === 'minutes'
              ? `${scheduleData.otMinutesTotal} min`
              : `${scheduleData.otQuartersTotal} quarter${scheduleData.otQuartersTotal === 1 ? '' : 's'}`,
            SAGE
          )}
          {renderMyScheduleMergedStatBox(
            'Late & Over Break / วันมาสายกับพักเกิน',
            String(scheduleData.lateCount), 'Late', LATE_RED,
            String(scheduleData.overCount), 'Over Break', BUTTER
          )}
          {/* Pressable only when there's itemized detail to actually show --
              allowanceDetail is optional (older cached data, or a brief
              deploy-skew window, see its own comment in client.ts) and an
              employee with no allowance entries that month has nothing to
              expand into either way, so this falls back to the same plain,
              non-interactive box the other stats use. */}
          {renderMyScheduleStatBox(
            'Special Allowance / เงินพิเศษ',
            `฿${scheduleData.allowanceTotal.toLocaleString(undefined, { maximumFractionDigits: 2 })}`,
            SCHEDULE_ACCENT_DARK,
            hasAllowanceDetail ? 'Tap for details / แตะเพื่อดูรายละเอียด' : '',
            hasAllowanceDetail ? () => setShowAllowanceDetail(true) : undefined
          )}
        </View>

        {/* Allowance + Unpaid Leave detail popups -- both built from the
            one shared renderDetailModal below (extracted 2026-11-16, real
            review catch: these two used to be ~40 lines of hand-copied,
            near-identical Modal JSX each, with only their *styles*
            centralized). monthYearSubtitle computed once, reused by both. */}
        {renderDetailModal(
          showAllowanceDetail,
          () => setShowAllowanceDetail(false),
          resetScheduleIdleTimer,
          'Special Allowance / เงินพิเศษ',
          monthYearSubtitle,
          // Scrollable list, not a plain View -- CLAUDE.md: one employee can
          // have several differently-named entries in the same month, and
          // the card's own maxHeight: '80%' cap would otherwise just let a
          // long list visually spill out past it (RN Views default to
          // overflow:'visible') instead of scrolling -- renderDetailModal's
          // ScrollView wrapper handles that for every row list passed in.
          (scheduleData?.allowanceDetail ?? []).map((entry, i) => (
            <View key={i} style={styles.detailModalRow}>
              <Text style={styles.detailModalRowLabel} numberOfLines={2}>{entry.label}</Text>
              <Text style={styles.detailModalRowAmount}>
                ฿{entry.amount.toLocaleString(undefined, { maximumFractionDigits: 2 })}
              </Text>
            </View>
          )),
          'Total / รวม',
          `฿${(scheduleData?.allowanceTotal ?? 0).toLocaleString(undefined, { maximumFractionDigits: 2 })}`
        )}

        {renderDetailModal(
          showUnpaidLeaveDetail,
          () => setShowUnpaidLeaveDetail(false),
          resetScheduleIdleTimer,
          'Unpaid Leave / ลาไม่รับค่าจ้าง',
          monthYearSubtitle,
          // No per-row amount, unlike the Allowance rows above -- Unpaid
          // Leave isn't itemized money per day in the data model, only a
          // single computed total (unpaidLeaveDeduction), so fabricating a
          // per-day split here risks not summing exactly to it.
          (scheduleData?.unpaidLeaveDetail ?? []).map((entry, i) => (
            <View key={i} style={styles.detailModalRow}>
              <Text style={styles.detailModalRowLabel} numberOfLines={2}>
                {entry.day} {scheduleData && MONTH_NAMES[scheduleData.month - 1]}
                {entry.half ? ' · Half Day / ครึ่งวัน' : ''}
              </Text>
            </View>
          )),
          'Total Deduction / ยอดหักรวม',
          // null (not eligible, no Salary on file this month) reads as "—",
          // same convention the Dashboard/Summary tab use for this figure --
          // never "฿0.00", which would misreport "eligible, zero deduction."
          scheduleData?.unpaidLeaveDeduction == null
            ? '—'
            : `฿${scheduleData.unpaidLeaveDeduction.toLocaleString(undefined, { maximumFractionDigits: 2 })}`,
          LATE_RED
        )}

        <Pressable
          style={styles.doneButton}
          onPress={resetSchedule}
        >
          <Text style={styles.buttonText}>Done / เสร็จสิ้น</Text>
        </Pressable>
        </View>
        </ScrollView>
      </LinearGradient>
    );
  }

  const feedbackOverlay = (
    <>
      {feedback && feedback.kind === 'success' && (
        <View style={[styles.feedbackCard, feedback.type === 'IN' ? styles.feedbackIn : styles.feedbackOut]}>
          <Text style={styles.feedbackType}>
            {feedback.type}
            {'\n'}
            <Text style={styles.thaiSmall}>{feedback.type === 'IN' ? 'เข้างาน' : 'ออกงาน'}</Text>
          </Text>
          <Text style={styles.feedbackName}>{feedback.name}</Text>
          <Text style={styles.feedbackTime}>{new Date(feedback.timestamp).toLocaleTimeString()}</Text>
          {feedback.late && <Text style={styles.feedbackLate}>Late / มาสาย</Text>}
          {feedback.ot && <Text style={styles.feedbackLate}>OT</Text>}
          {feedback.queued && <Text style={styles.feedbackLate}>Saved offline — will sync automatically{'\n'}บันทึกออฟไลน์ไว้แล้ว จะซิงค์อัตโนมัติ</Text>}
        </View>
      )}
      {feedback && feedback.kind === 'break' && (
        <View style={[styles.feedbackCard, styles.feedbackBreak]}>
          <Text style={styles.feedbackType}>
            {feedback.type === 'BREAK_START' ? 'BREAK' : 'BACK'}
            {'\n'}
            <Text style={styles.thaiSmall}>{feedback.type === 'BREAK_START' ? 'กำลังพัก' : 'กลับมาแล้ว'}</Text>
          </Text>
          <Text style={styles.feedbackName}>{feedback.name}</Text>
          <Text style={styles.feedbackTime}>{new Date(feedback.timestamp).toLocaleTimeString()}</Text>
          {feedback.type === 'BREAK_START' && feedback.durationMinutes != null && (
            <>
              <Text style={styles.feedbackBigLabel}>BACK BY / กลับภายใน</Text>
              <Text style={styles.feedbackBigValue}>
                {new Date(new Date(feedback.timestamp).getTime() + feedback.durationMinutes * 60000).toLocaleTimeString([], {
                  hour: '2-digit',
                  minute: '2-digit'
                })}
              </Text>
            </>
          )}
          {feedback.type === 'BREAK_END' && feedback.remainingMinutes != null && (
            <>
              <Text style={styles.feedbackBigLabel}>BREAK TIME LEFT TODAY / เวลาพักที่เหลือวันนี้</Text>
              <Text style={styles.feedbackBigValue}>{feedback.remainingMinutes} min / นาที</Text>
            </>
          )}
          {feedback.type === 'BREAK_END' && feedback.remainingMinutes == null && feedback.estimatedRemainingMinutes != null && (
            <>
              {/* Offline: no live server number available yet, so this is a
                  device-side ESTIMATE (see breakMinutesCache.ts) -- always
                  marked as such, never presented with the same confidence as
                  the confirmed online figure above. */}
              <Text style={styles.feedbackBigLabel}>BREAK TIME LEFT TODAY (ESTIMATE) / โดยประมาณ</Text>
              <Text style={styles.feedbackBigValue}>~{feedback.estimatedRemainingMinutes} min / นาที</Text>
            </>
          )}
          {/* "0 min left" above is already correct whether the break landed
              exactly on budget or past it (remainingMinutes/
              estimatedRemainingMinutes are both clamped at 0, see
              Attendance.gs's own comment on why) -- this line adds the
              "how far past" detail that clamping alone can't show, real
              feedback (2026-10-14): without it, an exact-budget break and a
              well-over one looked identical. */}
          {feedback.type === 'BREAK_END' && feedback.overMinutes != null && (
            <Text style={styles.feedbackOverBreak}>Over by {feedback.overMinutes} min / เกินมา {feedback.overMinutes} นาที</Text>
          )}
          {feedback.type === 'BREAK_END' && feedback.overMinutes == null && feedback.estimatedOverMinutes != null && (
            <Text style={styles.feedbackOverBreak}>
              ~Over by {feedback.estimatedOverMinutes} min (estimate) / เกินมาประมาณ {feedback.estimatedOverMinutes} นาที
            </Text>
          )}
          {feedback.queued && <Text style={styles.feedbackLate}>Saved offline — will sync automatically{'\n'}บันทึกออฟไลน์ไว้แล้ว จะซิงค์อัตโนมัติ</Text>}
        </View>
      )}
      {feedback && feedback.kind === 'error' && (
        <View style={[styles.feedbackCard, styles.feedbackError]}>
          <Text style={styles.feedbackName}>{feedback.message}</Text>
        </View>
      )}
    </>
  );

  // IN requires a shift pick (see the shift-section render below); BREAK_START
  // requires a duration pick (see the break-duration render below); OUT,
  // OUT OT, and BREAK_END don't use either -- matches onConfirm's own
  // guards exactly.
  const canConfirm =
    selection === 'IN' ? !!selectedShift : selection === 'BREAK_START' ? !!selectedBreakDuration : !!selection;

  // One continuous screen for the whole check-in flow -- entering the PIN
  // and confirming IN/OUT never feels like a page change, just this same
  // frame updating in place. lookupName === null shows the keypad;
  // otherwise it shows the name + IN/OUT/OUT OT + Confirm.
  return (
    <LinearGradient
      colors={['#ffffff', BG]}
      start={GRADIENT_START}
      end={GRADIENT_END}
      locations={GRADIENT_LOCATIONS}
      style={styles.container}
      // Any touch anywhere on this screen resets the idle timer (see
      // resetIdleTimer above) -- plain onTouchStart/onTouchMove observers,
      // not a Pressable/responder claim, so they never compete with or
      // block the real Pressables underneath for the touch itself, they
      // just also observe that a touch happened. onTouchMove covers a
      // slow drag/hold that moves without a fresh touch-down (e.g.
      // scrolling the ScrollView); the Special Shift wheel picker
      // specifically also calls resetIdleTimer straight from its own
      // onScrollBeginDrag/onScroll (see HourMinuteSliders' onActivity, and
      // WheelColumn's own use of it) since a FlatList's touch handling
      // isn't guaranteed to bubble a touch up to here at all.
      onTouchStart={resetIdleTimer}
      onTouchMove={resetIdleTimer}
    >
      <View style={styles.netStatusDot}>
        <View style={[styles.netDot, isConnected ? styles.netDotOnline : styles.netDotOffline]} />
      </View>

      {lookupName === null ? (
        <>
          <Text style={[styles.title, styles.titleDark]}>
            Enter Your Code{'\n'}
            <Text style={styles.thaiMedium}>กรอกรหัสของคุณ</Text>
          </Text>

          <View style={styles.badge}>
            <Text style={styles.badgeGlyph}>👤</Text>
          </View>

          <Dots length={PIN_LENGTH} filled={pin.length} light />
          <Keypad onPress={onPinKeyPress} disabled={isLookingUp} light />

          {isLookingUp && (
            <View style={styles.checkingRow}>
              <ActivityIndicator color={ACCENT_DARK} />
              <Text style={styles.checkingText}>Checking... / กำลังตรวจสอบ...</Text>
            </View>
          )}

          {lookupIssue && !isLookingUp && (
            <View style={styles.retryBox}>
              <Text style={styles.retryMessage}>{lookupIssue}</Text>
              <Pressable style={styles.retryButton} onPress={() => lookupPin(pin)}>
                <Text style={styles.retryButtonText}>Try Again / ลองอีกครั้ง</Text>
              </Pressable>
            </View>
          )}
        </>
      ) : (
        // ScrollView (not a plain Fragment) -- the Special Shift panel plus
        // the Thai sub-lines/bigger buttons/padding added this round can
        // push this branch's total content taller than the real Kiosk
        // tablet's screen (the container above has no scroll of its own,
        // fixed height, justifyContent:'center'). contentContainerStyle
        // keeps the original "centered when short" look for the common
        // case, while still allowing a scroll down to Confirm when a tall
        // combination (e.g. Special Shift panel open + Start Break visible)
        // would otherwise clip it.
        <ScrollView style={styles.checkinScroll} contentContainerStyle={styles.checkinScrollContent} showsVerticalScrollIndicator={false}>
          <Text style={[styles.title, styles.titleDark]}>
            Hi, {lookupName}
            {'\n'}
            <Text style={styles.thaiMedium}>สวัสดี, {lookupName}</Text>
          </Text>
          {/* onBreak gets its own subtitle: IN/OUT/OUT OT are hidden below
              while on break (see typeRow's !onBreak guard), so "Select IN or
              OUT" would be actively wrong -- there's nothing to select but
              Back from Break itself, which the auto-select effect above
              already pre-selects -- so the instruction is just to confirm,
              not to tap it again. */}
          <Text style={styles.subtitleDark}>
            {onBreak ? 'Confirm to end your break' : 'Select IN or OUT, then confirm'}
            {'\n'}
            <Text style={styles.thaiSmall}>{onBreak ? 'กดยืนยันเพื่อกลับมาทำงาน' : 'เลือก IN หรือ OUT แล้วกดยืนยัน'}</Text>
          </Text>

          {/* Shown on every successful lookup (not gated on onShift/onBreak --
              a not-yet-checked-in employee seeing "60 min left" is still
              correct, just not very interesting yet), real feedback
              2026-10-16: previously this number only ever appeared in the
              transient feedback card after confirming a break action, so
              there was no way to just check your remaining budget without
              committing to a Start Break/Back from Break tap first. */}
          {breakMinutesRemaining != null && (() => {
            // Mid-break: project what Back from Break would leave if
            // confirmed right now -- completed rounds plus this open round,
            // with the same per-round BREAK_WALK_DISCOUNT_MINUTES the server
            // (recordBreak_'s thisSessionMinutes) and the offline estimate
            // (queueOffline's breakSessionMinutes) both apply, so this
            // figure normally matches the success card shown a moment later.
            // It can still differ by about a minute: this re-renders only
            // every 15s and rounds against the tablet clock, while the
            // server rounds against its own clock when the request arrives.
            // Known accepted limitation, not compensated for: online,
            // breakStartedAt is the server's timestamp and Date.now() is the
            // tablet's, so a tablet clock that runs AHEAD overstates elapsed
            // time by the same amount (Math.max(0, ...) only guards a clock
            // that runs behind). Android's network time keeps that to
            // seconds in practice; a real fix would need the lookup response
            // to carry server time, a backend change not worth it for a
            // display-only hint.
            //
            // MAX_PROJECTED_BREAK_MS caught in review before shipping: a
            // 'confirmed' break record on this device is trusted forever
            // (breakState.ts), so a break started here and ended on ANOTHER
            // tablet this one never heard back from leaves a days-old
            // startedAt behind. Offline, that fed straight into this line as
            // "On break 1440 min / Over by 1380 min". No real break runs
            // this long, so past the cap this falls back to the plain
            // completed-rounds line, exactly what showed before this feature.
            // Also falls back whenever either input is missing.
            void breakNowTick; // read so the 15s interval re-renders this block
            const MAX_PROJECTED_BREAK_MS = 8 * 60 * 60 * 1000;
            const startedMs = onBreak && currentBreakStartedAt ? new Date(currentBreakStartedAt).getTime() : NaN;
            const elapsedMs = Date.now() - startedMs;
            const projecting = breakMinutesUsedTotal != null && !Number.isNaN(startedMs) && elapsedMs < MAX_PROJECTED_BREAK_MS;
            const elapsedRaw = projecting ? Math.max(0, Math.round(elapsedMs / 60000)) : 0;
            const projectedTotal = projecting ? (breakMinutesUsedTotal as number) + Math.max(0, elapsedRaw - BREAK_WALK_DISCOUNT_MINUTES) : 0;
            const shownRemaining = projecting ? Math.max(0, DAILY_BREAK_BUDGET_MINUTES - projectedTotal) : breakMinutesRemaining;
            const shownOver = projecting ? minutesOverBudget_(projectedTotal) ?? null : breakMinutesOver;
            const approx = breakMinutesIsEstimate ? '~' : '';
            return (
              <View style={styles.breakStatusRow}>
                {/* Elapsed time rides on the SAME line rather than its own
                    row, so being mid-break doesn't make this block taller
                    and push Confirm further down the 800x1340 portrait
                    screen (review note) -- at 14.5px the combined line still
                    fits one line at that width. */}
                <Text style={styles.breakStatusText}>
                  {projecting ? 'Left if you return now / เหลือถ้ากลับตอนนี้' : 'Break left today / เวลาพักที่เหลือวันนี้'}:{' '}
                  <Text style={styles.breakStatusValue}>
                    {approx}
                    {shownRemaining} min
                  </Text>
                  {breakMinutesIsEstimate && <Text style={styles.breakStatusEstimateTag}> (estimate)</Text>}
                  {projecting && <Text> · พักมาแล้ว {elapsedRaw} นาที</Text>}
                </Text>
                {shownOver != null && (
                  <Text style={styles.breakStatusOver}>
                    {approx}Over by {shownOver} min / เกินมา {shownOver} นาที
                  </Text>
                )}
              </View>
            );
          })()}

          {/* Hidden entirely while on break -- IN is impossible (already
              clocked in), and OUT/OUT OT, though technically valid (a
              clock-out always ends any in-progress break server-side), read
              as an easy accidental tap for someone who really just means to
              end their break. Forcing Back from Break first (OUT is still
              reachable right after, from the normal screen) trades one extra
              tap for someone leaving straight from a break against removing
              a whole class of "meant to resume, accidentally clocked out"
              mistakes. */}
          {!onBreak && (
            <>
              <View style={styles.typeRow}>
                {/* Tried hiding this once onShiftToday was true (2026-10-01,
                    v1.16.0) -- correct in principle, but the cache-first
                    display means IN visibly pops in then vanishes a couple
                    seconds later once the live correction lands, which an
                    employee watching it happen read as confusing/buggy
                    rather than reassuring. Reverted same day: IN always
                    shows again, same as before that change. The
                    already_clocked_in guard (recordAttendance_/
                    recordOfflineSyncedAttendance_, server-side) that used to
                    reject a genuine duplicate has since been removed
                    entirely (2026-10-02) -- a same-day duplicate IN now just
                    records another row, same as any other tap, instead of
                    being silently dropped with no trace (the real risk: a
                    mis-tap of IN instead of OUT at day's end, rejected
                    invisibly once an offline queue entry synced -- see
                    offlineQueue.ts). This button was always meant to stay
                    visible either way; that's no longer in tension with
                    anything server-side. */}
                <Pressable
                  style={[styles.typeButton, styles.typeButtonIn, selection === 'IN' && styles.typeButtonInSelected]}
                  onPress={() => selectType('IN')}
                  disabled={isProcessing}
                >
                  <Text style={[styles.typeButtonInText, selection === 'IN' && styles.typeButtonTextSelected]}>
                    IN{'\n'}
                    <Text style={styles.thaiSmall}>เข้างาน</Text>
                  </Text>
                </Pressable>
                <Pressable
                  style={[styles.typeButton, styles.typeButtonOut, selection === 'OUT' && styles.typeButtonOutSelected]}
                  onPress={() => selectType('OUT')}
                  disabled={isProcessing}
                >
                  <Text style={[styles.typeButtonOutText, selection === 'OUT' && styles.typeButtonTextSelected]}>
                    OUT{'\n'}
                    <Text style={styles.thaiSmall}>ออกงาน</Text>
                  </Text>
                </Pressable>
                <Pressable
                  style={[styles.typeButton, styles.typeButtonOt, selection === 'OUT_OT' && styles.typeButtonOtSelected]}
                  onPress={() => selectType('OUT_OT')}
                  disabled={isProcessing}
                >
                  <Text style={[styles.typeButtonOtText, selection === 'OUT_OT' && styles.typeButtonTextSelected]}>
                    OUT OT{'\n'}
                    <Text style={styles.thaiSmall}>ออก OT</Text>
                  </Text>
                </Pressable>
              </View>

              {selection === 'IN' && (
                <View style={styles.shiftSection}>
                  <Text style={styles.shiftLabel}>
                    Choose your shift{'\n'}
                    <Text style={styles.thaiTiny}>เลือกกะทำงาน</Text>
                  </Text>
                  <View style={styles.shiftGrid}>
                    {/* First 3 are always STANDARD_SHIFT_CHOICES (Attendance.gs) --
                        same for every employee, in this exact order (see
                        DEFAULT_SHIFT_CHOICES above). Anything past index 2 is
                        this specific employee's own ExtraShift. The divider
                        below only renders when there IS at least one, so
                        someone with none sees a plain, unbroken list straight
                        into the always-present Special Shift button (which is
                        never treated as an ExtraShift itself, and so never
                        gets separated by this divider either). */}
                    {shiftChoices.slice(0, 3).map(renderShiftButton)}
                    {shiftChoices.length > 3 && <View style={styles.shiftDivider} />}
                    {shiftChoices.slice(3).map(renderShiftButton)}
                    <Pressable
                      style={[styles.shiftButton, styles.specialShiftButton, specialShiftOpen && styles.shiftButtonSelected]}
                      onPress={() => (specialShiftOpen ? closeSpecialShift() : openSpecialShift())}
                      disabled={isProcessing}
                    >
                      <Text style={[styles.shiftButtonText, specialShiftOpen && styles.shiftButtonTextSelected]}>
                        🕐 Special Shift{'\n'}
                        <Text style={styles.thaiSmall}>กะพิเศษ</Text>
                      </Text>
                    </Pressable>
                  </View>

                  {specialShiftOpen && (
                    <View style={styles.specialShiftPanel}>
                      <View style={styles.specialShiftRow}>
                        <Text style={styles.specialShiftFieldLabel}>
                          Start time (Today){'\n'}
                          <Text style={styles.thaiTiny}>เวลาเริ่ม (วันนี้)</Text>
                        </Text>
                        <Text style={styles.specialShiftTimeValue}>{minutesToClockLabel_(specialStartMinutes)}</Text>
                      </View>
                      <HourMinuteSliders
                        hour={Math.floor(specialStartMinutes / 60)}
                        minute={specialStartMinutes % 60}
                        onHourChange={(h) => setSpecialStartMinutes(h * 60 + (specialStartMinutes % 60))}
                        onMinuteChange={(m) => setSpecialStartMinutes(Math.floor(specialStartMinutes / 60) * 60 + m)}
                        onActivity={resetIdleTimer}
                        disabled={isProcessing}
                      />

                      <View style={styles.specialShiftRow}>
                        <Text style={styles.specialShiftFieldLabel}>
                          Ends{'\n'}
                          <Text style={styles.thaiTiny}>สิ้นสุด</Text>
                        </Text>
                        <View style={styles.specialShiftDayToggle}>
                          <Pressable
                            style={[styles.specialShiftDayOption, !specialEndsNextDay && styles.specialShiftDayOptionSelected]}
                            onPress={() => setSpecialEndsNextDay(false)}
                            disabled={isProcessing}
                          >
                            <Text style={[styles.specialShiftDayOptionText, !specialEndsNextDay && styles.specialShiftDayOptionTextSelected]}>
                              Today{'\n'}
                              <Text style={styles.thaiTiny}>วันนี้</Text>
                            </Text>
                          </Pressable>
                          <Pressable
                            style={[styles.specialShiftDayOption, specialEndsNextDay && styles.specialShiftDayOptionSelected]}
                            onPress={() => setSpecialEndsNextDay(true)}
                            disabled={isProcessing}
                          >
                            <Text style={[styles.specialShiftDayOptionText, specialEndsNextDay && styles.specialShiftDayOptionTextSelected]}>
                              Tomorrow{'\n'}
                              <Text style={styles.thaiTiny}>พรุ่งนี้</Text>
                            </Text>
                          </Pressable>
                        </View>
                      </View>

                      <View style={styles.specialShiftRow}>
                        <Text style={styles.specialShiftFieldLabel}>
                          End time{'\n'}
                          <Text style={styles.thaiTiny}>เวลาเลิก</Text>
                        </Text>
                        <Text style={styles.specialShiftTimeValue}>{minutesToClockLabel_(specialEndMinutes)}</Text>
                      </View>
                      <HourMinuteSliders
                        hour={Math.floor(specialEndMinutes / 60)}
                        minute={specialEndMinutes % 60}
                        onHourChange={(h) => setSpecialEndMinutes(h * 60 + (specialEndMinutes % 60))}
                        onMinuteChange={(m) => setSpecialEndMinutes(Math.floor(specialEndMinutes / 60) * 60 + m)}
                        onActivity={resetIdleTimer}
                        disabled={isProcessing}
                      />

                      {specialShiftInvalid ? (
                        <Text style={styles.specialShiftWarning}>
                          End time must be after start, or choose Tomorrow.{'\n'}
                          <Text style={styles.thaiTiny}>เวลาเลิกต้องมากกว่าเวลาเริ่ม หรือเลือกพรุ่งนี้</Text>
                        </Text>
                      ) : (
                        <Text style={styles.specialShiftSummary}>
                          Special Shift: {minutesToClockLabel_(specialStartMinutes)} (Today) {'→'} {minutesToClockLabel_(specialEndMinutes)} (
                          {specialEndsNextDay ? 'Tomorrow' : 'Today'})
                        </Text>
                      )}
                      {(!isConnected || forcedOffline) && (
                        <Text style={styles.specialShiftWarning}>
                          Needs an internet connection to submit.{'\n'}
                          <Text style={styles.thaiTiny}>ต้องเชื่อมต่ออินเทอร์เน็ตก่อนถึงจะบันทึกได้</Text>
                        </Text>
                      )}
                    </View>
                  )}
                </View>
              )}
            </>
          )}

          {/* onBreak included alongside alreadyCheckedInToday: when ONLINE,
              alreadyCheckedInToday now comes from the server's onShift (see
              lookupPin's live branch above) -- a 48h lookback, not
              calendar-day-stamped, so a shift/break spanning midnight
              already stays correctly true on its own there. The OFFLINE
              fallback (tryLocalLookup) still only has the on-device,
              calendar-day-stamped marker (todayKey() in checkinState.ts)
              to go on, which WOULD read false the next day for a break
              that's actually still open across midnight -- onBreak is
              OR'd in specifically to cover that offline case (the on-device
              break marker isn't calendar-day-stamped the same way). onBreak
              =true always implies already checked in, so this can't wrongly
              show the button for someone who never clocked in. Styled as
              the primary action (breakButtonPrimary) when onBreak, since
              typeRow is hidden above and this is the only button on screen
              -- the smaller secondary look only makes sense when it's
              sitting alongside IN/OUT/OUT OT. */}
          {(alreadyCheckedInToday || onBreak) && (
            <Pressable
              style={[
                styles.breakButton,
                onBreak && styles.breakButtonPrimary,
                (selection === 'BREAK_START' || selection === 'BREAK_END') && styles.breakButtonSelected
              ]}
              onPress={() => selectType(onBreak ? 'BREAK_END' : 'BREAK_START')}
              disabled={isProcessing}
            >
              <Text
                style={[
                  styles.breakButtonText,
                  onBreak && styles.breakButtonPrimaryText,
                  (selection === 'BREAK_START' || selection === 'BREAK_END') && styles.typeButtonTextSelected
                ]}
              >
                {onBreak ? '💪 Back from Break' : '☕ Start Break'}
                {'\n'}
                <Text style={onBreak ? styles.thaiMedium : styles.thaiSmall}>{onBreak ? 'กลับจากพัก' : 'เริ่มพัก'}</Text>
              </Text>
            </Pressable>
          )}

          {selection === 'BREAK_START' && (
            <View style={styles.shiftSection}>
              <Text style={styles.shiftLabel}>
                How long is your break?{'\n'}
                <Text style={styles.thaiTiny}>จะพักนานแค่ไหน?</Text>
              </Text>
              <View style={styles.shiftGrid}>
                {BREAK_DURATION_CHOICES.map((minutes) => (
                  <Pressable
                    key={minutes}
                    style={[styles.shiftButton, selectedBreakDuration === minutes && styles.shiftButtonSelected]}
                    onPress={() => setSelectedBreakDuration(minutes)}
                    disabled={isProcessing}
                  >
                    <Text style={[styles.shiftButtonText, selectedBreakDuration === minutes && styles.shiftButtonTextSelected]}>
                      {minutes} min / {minutes} นาที
                    </Text>
                  </Pressable>
                ))}
              </View>
            </View>
          )}

          <Pressable
            style={[styles.confirmButton, (!canConfirm || isProcessing) && styles.confirmButtonDisabled]}
            onPress={onConfirm}
            disabled={!canConfirm || isProcessing}
          >
            {isProcessing ? (
              <ActivityIndicator color={TEXT} />
            ) : (
              <Text style={[styles.confirmButtonText, !canConfirm && styles.confirmButtonTextDisabled]}>
                Confirm{'\n'}
                <Text style={[styles.thaiMedium, !canConfirm && styles.confirmButtonTextDisabled]}>ยืนยัน</Text>
              </Text>
            )}
          </Pressable>

          <Pressable style={styles.cancelLink} onPress={resetCheckin} disabled={isProcessing}>
            <Text style={styles.cancelLinkText}>
              Not you? Cancel{'\n'}
              <Text style={styles.thaiTiny}>ไม่ใช่คุณ? ยกเลิก</Text>
            </Text>
          </Pressable>
        </ScrollView>
      )}

      {feedbackOverlay}

      {lookupName === null && (
        <Pressable style={[styles.scheduleButton, styles.cornerButtonLight]} onPress={() => setMode('scheduleEntry')}>
          <Text style={styles.cornerButtonTextLight}>My Schedule / ตารางงาน</Text>
        </Pressable>
      )}
      {lookupName === null && (
        <Pressable style={[styles.cornerButton, styles.cornerButtonLight]} onPress={() => setMode('exit')}>
          <Text style={styles.cornerButtonTextLight}>Admin / แอดมิน</Text>
        </Pressable>
      )}
      {lookupName === null && <Text style={styles.versionText}>v{APP_VERSION}</Text>}
    </LinearGradient>
  );
}

// "Blossom" theme: Baloo 2 (rounded, friendly) for headings/buttons/labels,
// Nunito for body copy and dense data (calendar numbers, times) -- see the
// Blossom Kiosk design-preview Artifact this was matched against. Sky
// pastel palette below, chosen over Peach/Mint/Lavender/Blush/etc.
const FONT_DISPLAY_MEDIUM = 'Baloo2_500Medium';
const FONT_DISPLAY_SEMIBOLD = 'Baloo2_600SemiBold';
const FONT_DISPLAY_BOLD = 'Baloo2_700Bold';
const FONT_DISPLAY_EXTRABOLD = 'Baloo2_800ExtraBold';
const FONT_BODY_MEDIUM = 'Nunito_500Medium';
const FONT_BODY_SEMIBOLD = 'Nunito_600SemiBold';
const FONT_BODY_BOLD = 'Nunito_700Bold';
const FONT_BODY_EXTRABOLD = 'Nunito_800ExtraBold';

// Sky Medium palette (a step more saturated than the original "Sky Soft" --
// that one read as too washed-out). IN/OUT/OT keep their own fixed semantic
// colors (sage/rose/butter) no matter what the brand accent is, same rule
// as the web preview.
const BG = '#E4F1FC';
const CARD = '#F6FBFF';
const BORDER = '#BFDDF3';
const ACCENT = '#85C2EE';
const ACCENT_DARK = '#2C74AD';
const ACCENT_BG = '#D9EDFB';
const SAGE = '#6E9C69';
// Same red calendarDotLate already used for the per-day Late dot -- named
// here (rather than a second hardcoded '#c0392b') so the My Schedule
// summary grid's Late number can reuse the exact same color without a
// duplicate literal that could drift from it later.
const LATE_RED = '#c0392b';
// Deliberately more saturated (and darker) than SAGE above (that one's the
// soft IN-button fill) -- Confirm needs to read as "the one button to
// press" at a glance, not blend in with the rest of the pastel palette.
// Specifically dark enough that white text on it clears WCAG AA's 4.5:1
// contrast minimum for normal-size text (~4.7:1 here) -- a lighter,
// brighter green reads "more vivid" but drops white text below that
// threshold.
const CONFIRM_GREEN = '#1E8449';
const SAGE_BG = '#E8F2E4';
const SAGE_BORDER = '#CDE3C6';
const BUTTER = '#C98A22';
const BUTTER_BG = '#FFF3D6';
const BUTTER_BORDER = '#F3DFA6';
const ROSE_BG = '#FCE4E1';
const ROSE_TEXT = '#C2604F';
const ROSE_BORDER = '#F4C6BD';
// Break button -- deliberately teal, distinct from IN (sage green), OUT
// (rose red), and OUT OT (butter amber) so it doesn't read as a fourth
// variant of "clock in/out" at a glance.
const TEAL = '#2E8E8E';
const TEAL_BG = '#E1F2F1';
const TEAL_BORDER = '#BEE0DE';
const TEXT = '#503A2E';
const TEXT_MUTED = '#9C8171';

// My Schedule and Admin Exit PIN get their own fixed accent, independent of
// the main Sky accent above -- the point is telling them apart from Enter
// Code at a glance (two screens that otherwise looked near-identical), not
// following whatever the main flow's accent happens to be.
const SCHEDULE_ACCENT_BG = '#F3ECFB'; // Violet Soft
const SCHEDULE_ACCENT_DARK = '#8C6FBE';
const SCHEDULE_BORDER = '#E1D3F3';
const SCHEDULE_CARD = '#FCFAFF'; // "worked" calendar days -- near-white, standing out from the muted violet default cells
// Saturday matches the Dashboard web calendar's --saturday-bg
// (attendance-dashboard/index.html) exactly -- one consistent light-blue
// vocabulary across both surfaces. Sunday does NOT reuse that Dashboard's
// --sunday-bg (#FDECEE) -- this screen's calendar, unlike the Dashboard's,
// already has calendarCellHoliday/calendarCellLeave in that same pale
// peach/pink family (#FFF3E0/#FDECEA), and #FDECEE sits close enough to
// calendarCellLeave's #FDECEA (4/255 apart) to be indistinguishable at a
// glance -- exactly what this change exists to prevent. A more clearly
// "red" (less peach) shade keeps Sunday unmistakable from a Leave day in
// this screen's specific palette.
const CALENDAR_SATURDAY_BG = '#E8F1FE';
const CALENDAR_SUNDAY_BG = '#F8D7DA';
const EXIT_ACCENT_BG = '#FAD9C8'; // Warm Medium
const EXIT_ACCENT_DARK = '#A83A1C';
const EXIT_BORDER = '#EEB79B';

// "Glow" background from the web preview -- a soft white glow near the top
// fading into the Sky background, not a flat fill. The preview's CSS recipe
// is a wide/short radial ellipse (120% width x 55% height, centered just
// above the top edge) -- expo-linear-gradient has no radial mode, but at
// 120% width the ellipse already extends past both screen edges, so at any
// given height the color barely varies left-to-right; a plain top-to-bottom
// linear fade is a very close stand-in. The 0.68 stop matches "0%, 68%"
// from the preview.
const GRADIENT_START = { x: 0.5, y: 0 };
const GRADIENT_END = { x: 0.5, y: 1 };
const GRADIENT_LOCATIONS: [number, number] = [0, 0.68];

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#000', alignItems: 'center', justifyContent: 'center', padding: 24 },
  // See the ScrollView wrapping the post-lookup (Hi, {name}) branch. flex:1
  // (not just alignSelf:'stretch') is load-bearing here: without an actual
  // height bound, an RN ScrollView sizes to its full content height instead
  // of being clamped by its parent, so it would never scroll at all -- just
  // grow taller than the screen and get centered by the container's own
  // justifyContent:'center', overflowing top and bottom with nothing
  // reachable. flex:1 makes it fill the container's real (bounded) height
  // instead, so content taller than that genuinely scrolls;
  // checkinScrollContent's flexGrow:1 + centering below still keeps the
  // original "centered when short" look for the common case.
  checkinScroll: { flex: 1, width: '100%' },
  checkinScrollContent: { flexGrow: 1, alignItems: 'center', justifyContent: 'center', paddingVertical: 12 },
  // My Schedule's scheduleResult screen -- same flex:1-is-load-bearing
  // reasoning as checkinScroll above (without it this never actually
  // scrolls, just grows past the screen). No flexGrow:1/justifyContent:
  // 'center' here unlike checkinScrollContent -- this content should start
  // at the top and flow down (a calendar grid, not a short confirmation
  // message), never float vertically centered when it happens to be short.
  scheduleResultScroll: { flex: 1, width: '100%' },
  scheduleResultScrollContent: { alignItems: 'center', paddingBottom: 12 },
  // Thai sub-line tiers -- English stays primary (the existing styles below,
  // now all a notch larger per the owner's sizing request), Thai rides along
  // underneath as a nested <Text>{'\n'}<Text style={thaiXxx}> so it inherits
  // the parent's color automatically instead of needing its own per context.
  // Three sizes only, picked by how big the English line next to it is, not
  // one-off per site.
  thaiTiny: { fontSize: 11, fontFamily: FONT_BODY_SEMIBOLD },
  thaiSmall: { fontSize: 13, fontFamily: FONT_BODY_SEMIBOLD },
  thaiMedium: { fontSize: 15, fontFamily: FONT_BODY_SEMIBOLD },
  title: { color: TEXT, fontSize: 25, fontFamily: FONT_DISPLAY_BOLD, marginBottom: 8, textAlign: 'center' },
  titleDark: { color: TEXT },
  titleDanger: { color: '#3A1210' },
  subtitleDark: { color: TEXT_MUTED, fontSize: 16.5, fontFamily: FONT_BODY_MEDIUM, marginBottom: 8, textAlign: 'center' },
  breakStatusRow: { alignItems: 'center', marginBottom: 10 },
  breakStatusText: { fontSize: 14.5, fontFamily: FONT_BODY_MEDIUM, color: TEXT_MUTED, textAlign: 'center' },
  breakStatusValue: { fontFamily: FONT_DISPLAY_BOLD, color: SAGE },
  breakStatusEstimateTag: { fontFamily: FONT_BODY_MEDIUM, color: TEXT_MUTED },
  breakStatusOver: { fontSize: 13.5, fontFamily: FONT_DISPLAY_BOLD, color: BUTTER, textAlign: 'center', marginTop: 2 },
  monthNavRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 18, marginBottom: 4 },
  monthNavButton: { padding: 8, borderRadius: 999 },
  monthNavButtonDisabled: { opacity: 0.3 },
  monthNavArrow: { fontSize: 28, fontFamily: FONT_DISPLAY_BOLD, color: SCHEDULE_ACCENT_DARK, lineHeight: 30 },
  monthNavArrowDisabled: { color: TEXT_MUTED },
  monthNavLoading: { width: 120 },
  // Refresh button moved here, next to the employee's own name, after live
  // feedback that its first spot (inside monthNavRow, next to the ‹ › month
  // arrows) rendered too thin/easy to miss (2026-12-03). flex:1 on the name
  // Text (scheduleTitleText, below) lets a long name keep wrapping/centering
  // the way styles.title already does everywhere else, while this row's
  // fixed-size button never gets squeezed by it.
  scheduleTitleRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', width: '100%', gap: 10, marginBottom: 8 },
  // flexShrink (not flex:1) -- a short name keeps its own natural width so
  // the name+button pair centers as one group (matching monthNavRow's own
  // centered-group look just below); flexShrink still lets a long name wrap
  // to 2 lines instead of overflowing past the button or off the screen.
  scheduleTitleText: { flexShrink: 1, marginBottom: 0 },
  // Solid violet pill with a "Refresh" label -- picked by the admin
  // 2026-12-04 from 5 mockups, after the bare glyph alone (v1.37.2/3) still
  // read as too easy to miss. Deliberately a capsule around glyph+label, not
  // a circle around the glyph alone -- that earlier circle version was
  // explicitly rejected (2026-12-03). Kept short enough (paddingVertical 6 +
  // a ~20pt icon slot) to stay inside the 25pt title's own line height, so
  // the row -- and with it aboveGridHeight/the calendar cells -- doesn't grow.
  scheduleRefreshButton: {
    backgroundColor: SCHEDULE_ACCENT_DARK,
    borderRadius: 999,
    paddingVertical: 6,
    paddingHorizontal: 18
  },
  scheduleRefreshButtonBusy: { opacity: 0.75 },
  // 2026-12-04 follow-up: the ⟳ glyph was dropped in favor of the old stale
  // banner's plain text capsule (label shortened to just "Refresh" to save
  // width next to a long name). The glyph's no-fontFamily workaround (Baloo2
  // has no Miscellaneous Symbols coverage) went with it -- the label is plain
  // Latin text, which Baloo2 covers fine.
  scheduleRefreshLabelSlot: { minWidth: 62, height: 20, alignItems: 'center', justifyContent: 'center' },
  scheduleRefreshLabel: { color: '#FFFFFF', fontSize: 15, fontFamily: FONT_DISPLAY_BOLD, lineHeight: 20 },
  staleBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    backgroundColor: '#FFF3E0',
    borderWidth: 1,
    borderColor: '#F0D9A8',
    borderRadius: 12,
    paddingVertical: 8,
    paddingHorizontal: 12,
    marginTop: 6,
    marginBottom: 6,
    maxWidth: 320,
    // Its parent is a plain, full-width View (see the aboveGridHeight
    // measurement wrapper above) rather than the old centered-by-default
    // layout, so without this the capped-width (maxWidth:320) banner sits
    // flush against the left edge instead of centered under the title.
    alignSelf: 'center'
  },
  staleBannerText: { flex: 1, color: '#8A5A1E', fontSize: 12, fontFamily: FONT_BODY_MEDIUM },
  subtitleDanger: { color: '#A9645D', fontSize: 14.5, fontFamily: FONT_BODY_MEDIUM, marginBottom: 8, textAlign: 'center' },
  badge: {
    width: 64,
    height: 64,
    borderRadius: 24,
    backgroundColor: SAGE_BG,
    borderWidth: 1,
    borderColor: SAGE_BORDER,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 6
  },
  badgeSchedule: { backgroundColor: SCHEDULE_ACCENT_BG, borderColor: SCHEDULE_BORDER },
  badgeDanger: { backgroundColor: EXIT_ACCENT_BG, borderColor: EXIT_BORDER },
  badgeGlyph: { fontSize: 26 },
  netStatusDot: { position: 'absolute', top: 16, right: 16 },
  netDot: { width: 12, height: 12, borderRadius: 6 },
  netDotOnline: { backgroundColor: '#7cb987' },
  netDotOffline: { backgroundColor: '#c0392b' },
  retryBox: { marginTop: 20, alignItems: 'center' },
  retryMessage: { color: '#C0392B', fontSize: 14.5, fontFamily: FONT_BODY_MEDIUM, textAlign: 'center', marginBottom: 10, maxWidth: 300 },
  retryButton: { backgroundColor: TEXT, borderRadius: 999, paddingVertical: 14, paddingHorizontal: 34 },
  retryButtonText: { color: '#fff', fontSize: 16.5, fontFamily: FONT_DISPLAY_BOLD, textAlign: 'center' },
  confirmButton: {
    marginTop: 44, // extra separation from Start Break/the shift pickers above -- was 32, read as too close to Start Break specifically
    // Bold, saturated green (not the soft accent blue used elsewhere) so
    // Confirm reads as THE action to take, at a glance, distinct from every
    // other pastel button on this screen.
    backgroundColor: CONFIRM_GREEN,
    borderRadius: 999,
    paddingVertical: 22, // was 18
    paddingHorizontal: 64,
    alignItems: 'center'
  },
  confirmButtonDisabled: { backgroundColor: '#DCE9F5' },
  checkingRow: { flexDirection: 'row', alignItems: 'center', gap: 10, marginTop: 24 },
  checkingText: { color: TEXT_MUTED, fontSize: 15.5, fontFamily: FONT_BODY_SEMIBOLD },
  cancelLink: {
    marginTop: 20,
    backgroundColor: CARD,
    borderWidth: 1,
    borderColor: BORDER,
    borderRadius: 999,
    paddingVertical: 12,
    paddingHorizontal: 22
  },
  cancelLinkText: { color: TEXT_MUTED, fontSize: 14.5, fontFamily: FONT_BODY_BOLD, textAlign: 'center' },
  subtitle: { color: 'rgba(255,255,255,0.6)', fontSize: 15, marginBottom: 24 },
  // justifyContent: 'center' -- added alongside typeButton's fixed width
  // below (was flex: 1, stretching to fill this row's whole width) so the
  // now-narrower group of 3 buttons sits centered instead of hugging the
  // screen edges.
  typeRow: { flexDirection: 'row', gap: 12, marginTop: 20, marginBottom: 8, justifyContent: 'center' },
  typeButton: {
    // Fixed, uniform width -- was flex: 1 (each button stretched to fill
    // whatever share of the row it happened to get, so IN ended up
    // narrower than OUT OT). A user mockup comparison (2026-10-02, "แบบ A")
    // settled on a uniform-width look; 130 (not the mockup's naive scaled
    // value, bumped up after code review) leaves ~100px of content width
    // after padding/border, comfortably fitting "OUT OT" at this button's
    // actual fontSize (19, typeButtonOtText) on one line -- a narrower
    // width risked wrapping that one label onto 2 lines, making that
    // button visibly taller than IN/OUT next to it since none of the
    // three has a fixed/matching height. Text size itself is unchanged.
    width: 130,
    borderRadius: 20,
    paddingVertical: 22, // was 18 -- bigger touch target + room for the Thai sub-line
    paddingHorizontal: 13, // was 22 -- tightened alongside the width reduction above
    borderWidth: 2,
    alignItems: 'center'
  },
  breakButton: {
    alignSelf: 'center',
    width: '64%',
    marginTop: 28, // extra separation from typeRow above (beyond typeRow's own marginBottom: 8) so this reads as a distinct, secondary action, not a fourth IN/OUT/OUT OT button
    marginBottom: 8,
    borderRadius: 16,
    paddingVertical: 15, // was 12
    paddingHorizontal: 12,
    borderWidth: 2,
    borderColor: TEAL_BORDER,
    backgroundColor: TEAL_BG,
    alignItems: 'center'
  },
  breakButtonSelected: { backgroundColor: TEAL, borderColor: TEAL },
  breakButtonText: { color: TEAL, fontSize: 16.5, fontFamily: FONT_DISPLAY_EXTRABOLD, textAlign: 'center' },
  // Sole button on screen while on break (typeRow hidden) -- bigger and
  // full-width instead of the smaller "secondary action" size breakButton
  // normally has next to IN/OUT/OUT OT. Deliberately leaves
  // backgroundColor/borderColor alone (still the outlined TEAL_BG/
  // TEAL_BORDER look from breakButton) rather than pre-applying breakButtonSelected's
  // solid TEAL here -- that solid fill is the tap feedback for "this is
  // what Confirm is about to submit", and giving the button that look
  // before it's even tapped would make the actual selected state
  // indistinguishable from the unselected one.
  breakButtonPrimary: {
    width: '100%',
    marginTop: 20,
    paddingVertical: 24 // was 20
  },
  breakButtonPrimaryText: { fontSize: 21 }, // was 19
  feedbackBreak: { backgroundColor: TEAL },
  typeButtonIn: { backgroundColor: SAGE_BG, borderColor: SAGE_BORDER },
  typeButtonOut: { backgroundColor: ROSE_BG, borderColor: ROSE_BORDER },
  typeButtonOt: { backgroundColor: BUTTER_BG, borderColor: BUTTER_BORDER },
  typeButtonInSelected: { backgroundColor: SAGE, borderColor: SAGE },
  // OUT stays this fixed rose/red regardless of accent palette -- same rule
  // as the web preview, so it always reads as recognizably "OUT" no matter
  // what theme is picked later.
  typeButtonOutSelected: { backgroundColor: ROSE_TEXT, borderColor: ROSE_TEXT },
  typeButtonOtSelected: { backgroundColor: BUTTER, borderColor: BUTTER },
  typeButtonInText: { color: SAGE, fontSize: 19, fontFamily: FONT_DISPLAY_EXTRABOLD, textAlign: 'center' },
  typeButtonOutText: { color: ROSE_TEXT, fontSize: 19, fontFamily: FONT_DISPLAY_EXTRABOLD, textAlign: 'center' },
  typeButtonOtText: { color: BUTTER, fontSize: 19, fontFamily: FONT_DISPLAY_EXTRABOLD, textAlign: 'center' },
  typeButtonTextSelected: { color: '#fff' },
  // The IN-only shift picker -- reuses the Sky accent (ACCENT/ACCENT_BG/
  // BORDER) already used for Confirm below, rather than borrowing the
  // Schedule screen's violet or introducing a new color family, since this
  // lives on the same screen as Confirm.
  shiftSection: { width: '100%', maxWidth: 420, marginTop: 4 },
  shiftLabel: {
    color: TEXT_MUTED,
    fontSize: 14.5,
    fontFamily: FONT_BODY_EXTRABOLD,
    textAlign: 'center',
    marginBottom: 10,
    textTransform: 'uppercase',
    letterSpacing: 0.3
  },
  shiftGrid: { gap: 10 },
  // Separates the 3 always-the-same STANDARD_SHIFT_CHOICES from this one
  // employee's own ExtraShift options below -- only rendered when there's
  // at least one (see the shiftGrid JSX), so it never appears between the
  // 3 standard ones and a bare Special Shift button. shiftGrid's own
  // `gap: 10` already spaces this the same as every other item -- no
  // margin needed here.
  shiftDivider: { height: 1, backgroundColor: BORDER },
  shiftButton: {
    borderRadius: 16,
    borderWidth: 2,
    borderColor: BORDER,
    backgroundColor: CARD,
    paddingVertical: 17, // was 14
    alignItems: 'center'
  },
  shiftButtonSelected: { backgroundColor: ACCENT, borderColor: ACCENT },
  shiftButtonText: { color: TEXT, fontSize: 17.5, fontFamily: FONT_BODY_EXTRABOLD, textAlign: 'center' },
  shiftButtonTextSelected: { color: '#fff' },
  // Deliberately styled via the same shiftButton/shiftButtonSelected base as
  // the normal shift choices (just a border-color accent) -- reads as one
  // more option in the same family, not a visually separate feature.
  specialShiftButton: { borderColor: TEAL_BORDER },
  specialShiftPanel: {
    marginTop: 14,
    borderRadius: 16,
    borderWidth: 2,
    borderColor: TEAL_BORDER,
    backgroundColor: TEAL_BG,
    padding: 14,
    gap: 4
  },
  specialShiftRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginTop: 8
  },
  specialShiftFieldLabel: { color: TEXT_MUTED, fontSize: 13, fontFamily: FONT_BODY_EXTRABOLD },
  specialShiftTimeValue: { color: TEAL, fontSize: 20, fontFamily: FONT_DISPLAY_EXTRABOLD },
  // Wheel picker (replaces the old Hour/Minute sliders -- see
  // HourMinuteSliders' own comment). Sizes/opacities below are the exact
  // values from the approved mockup's "Minimal" variant, refined once more
  // per request (selected size bumped two steps, 21->30).
  wheelRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 10, marginTop: 4 },
  wheelColon: { color: TEAL, fontSize: 26, fontFamily: FONT_DISPLAY_EXTRABOLD, paddingBottom: 2 },
  wheelColumn: { flexGrow: 0, height: WHEEL_HEIGHT, width: 90 },
  wheelColumnContent: { paddingVertical: WHEEL_PADDING },
  wheelItemRow: { height: WHEEL_ROW_HEIGHT, alignItems: 'center', justifyContent: 'center' },
  wheelItemText: { fontFamily: FONT_BODY_EXTRABOLD, textAlign: 'center' },
  wheelItemSelected: { color: TEXT, fontSize: 30, opacity: 1 },
  wheelItemNear: { color: TEXT_MUTED, fontSize: 19, opacity: 0.55 },
  wheelItemFar: { color: TEXT_MUTED, fontSize: 15, opacity: 0.28 },
  specialShiftDayToggle: { flexDirection: 'row', gap: 8 },
  specialShiftDayOption: {
    borderRadius: 999,
    borderWidth: 2,
    borderColor: TEAL_BORDER,
    backgroundColor: CARD,
    paddingVertical: 6,
    paddingHorizontal: 14
  },
  specialShiftDayOptionSelected: { backgroundColor: TEAL, borderColor: TEAL },
  specialShiftDayOptionText: { color: TEAL, fontSize: 13, fontFamily: FONT_BODY_EXTRABOLD },
  specialShiftDayOptionTextSelected: { color: '#fff' },
  specialShiftSummary: {
    marginTop: 10,
    color: TEXT,
    fontSize: 13.5,
    fontFamily: FONT_BODY_SEMIBOLD,
    textAlign: 'center'
  },
  specialShiftWarning: {
    marginTop: 10,
    color: '#C0392B',
    fontSize: 12.5,
    fontFamily: FONT_BODY_BOLD,
    textAlign: 'center'
  },
  dots: { flexDirection: 'row', gap: 20, marginTop: 20, marginBottom: 36 },
  dot: {
    width: 22,
    height: 22,
    borderRadius: 11,
    borderWidth: 2,
    borderColor: 'rgba(255,255,255,0.4)'
  },
  dotFilled: { backgroundColor: '#fff', borderColor: '#fff' },
  dotDanger: { borderColor: EXIT_BORDER },
  dotFilledDanger: { backgroundColor: '#C0392B', borderColor: '#C0392B' },
  dotLight: { borderColor: BORDER },
  dotFilledLight: { backgroundColor: ACCENT_DARK, borderColor: ACCENT_DARK },
  dotSchedule: { borderColor: SCHEDULE_BORDER }, // light outline so empty dots are visible on the violet Schedule background
  dotFilledSchedule: { backgroundColor: SCHEDULE_ACCENT_DARK, borderColor: SCHEDULE_ACCENT_DARK },
  dotError: { borderColor: '#c0392b', backgroundColor: '#c0392b' },
  errorText: { color: '#C0392B', fontSize: 15.5, fontFamily: FONT_BODY_SEMIBOLD, marginTop: 20, textAlign: 'center' },
  keypad: { gap: 16 },
  keypadRow: { flexDirection: 'row', gap: 16 },
  key: {
    width: 92, // was 84 -- bigger touch target
    height: 92,
    borderRadius: 46,
    backgroundColor: 'rgba(255,255,255,0.1)',
    alignItems: 'center',
    justifyContent: 'center'
  },
  keyDanger: { backgroundColor: '#ffffff', borderWidth: 1.5, borderColor: EXIT_BORDER },
  keyLight: { backgroundColor: '#ffffff', borderWidth: 1, borderColor: BORDER },
  keySchedule: { backgroundColor: '#ffffff', borderWidth: 1.5, borderColor: SCHEDULE_BORDER },
  keyText: { color: '#fff', fontSize: 32, fontFamily: FONT_DISPLAY_BOLD },
  keyTextSmall: { color: 'rgba(255,255,255,0.7)', fontSize: 14, fontFamily: FONT_BODY_BOLD, textAlign: 'center' },
  keyTextLight: { color: TEXT },
  scheduleButton: {
    position: 'absolute',
    bottom: 24,
    left: 24,
    backgroundColor: 'rgba(255,255,255,0.15)',
    paddingVertical: 8,
    paddingHorizontal: 16,
    borderRadius: 999
  },
  cornerButton: {
    position: 'absolute',
    bottom: 24,
    right: 24,
    backgroundColor: 'rgba(255,255,255,0.15)',
    paddingVertical: 10,
    paddingHorizontal: 18,
    borderRadius: 999
  },
  cornerButtonText: { color: 'rgba(255,255,255,0.7)', fontSize: 13.5, fontFamily: FONT_DISPLAY_SEMIBOLD },
  cornerButtonLight: { backgroundColor: ACCENT_BG },
  cornerButtonTextLight: { color: ACCENT_DARK, fontSize: 13.5, fontFamily: FONT_DISPLAY_BOLD },
  // Schedule/Exit corner buttons ("Cancel") follow those screens' own
  // accent instead of the main Sky one -- swapped in for cornerButtonLight
  // on just those two screens, same structural cornerButton/scheduleButton
  // base underneath.
  cornerButtonSchedule: { backgroundColor: SCHEDULE_ACCENT_BG },
  cornerButtonTextSchedule: { color: SCHEDULE_ACCENT_DARK, fontSize: 13.5, fontFamily: FONT_DISPLAY_BOLD },
  cornerButtonExit: { backgroundColor: EXIT_ACCENT_BG },
  cornerButtonTextExit: { color: EXIT_ACCENT_DARK, fontSize: 13.5, fontFamily: FONT_DISPLAY_BOLD },
  versionText: {
    position: 'absolute',
    bottom: 4,
    left: 0,
    right: 0,
    textAlign: 'center',
    color: TEXT_MUTED,
    fontSize: 10,
    fontFamily: FONT_BODY_SEMIBOLD
  },
  // Kept deliberately compact -- this floats over the same keypad screen
  // the next person in line is about to use, so it must never eat into the
  // number rows below it (was 20% top + 32 vertical padding, tall enough to
  // cover the first keypad row on the real tablet).
  feedbackCard: {
    position: 'absolute',
    top: '14%',
    left: 40,
    right: 40,
    borderRadius: 20,
    paddingVertical: 16,
    alignItems: 'center'
  },
  feedbackIn: { backgroundColor: SAGE },
  feedbackOut: { backgroundColor: ROSE_TEXT },
  feedbackError: { backgroundColor: '#c0392b' },
  feedbackType: { color: '#fff', fontSize: 24, fontFamily: FONT_DISPLAY_EXTRABOLD, letterSpacing: 2, textAlign: 'center' },
  feedbackName: { color: '#fff', fontSize: 18.5, fontFamily: FONT_DISPLAY_BOLD, marginTop: 4, textAlign: 'center' },
  feedbackTime: { color: 'rgba(255,255,255,0.8)', fontSize: 14, fontFamily: FONT_BODY_MEDIUM, marginTop: 2 },
  // Used by the Break feedback card only -- "Back by HH:MM" (Start Break)
  // and "N min left today" (Back from Break) are the whole point of that
  // card, so they get the same visual weight as a stopwatch readout instead
  // of the small feedbackLate pill every other tag on this card uses.
  feedbackBigLabel: {
    color: 'rgba(255,255,255,0.85)',
    fontSize: 13,
    fontFamily: FONT_DISPLAY_BOLD,
    letterSpacing: 1.2,
    marginTop: 10,
    textAlign: 'center'
  },
  feedbackBigValue: { color: '#fff', fontSize: 42, fontFamily: FONT_DISPLAY_EXTRABOLD, marginTop: 2 },
  feedbackLate: {
    color: '#fff',
    backgroundColor: 'rgba(0,0,0,0.25)',
    fontSize: 12,
    fontFamily: FONT_DISPLAY_BOLD,
    marginTop: 6,
    paddingVertical: 4,
    paddingHorizontal: 12,
    borderRadius: 10,
    textAlign: 'center'
  },
  // Same pill shape as feedbackLate, BUTTER background instead -- reuses
  // the same amber/orange already established for "over break" everywhere
  // else in this screen (My Schedule's calendarDotOverBreak/legend dot),
  // so this reads as the same signal, not a new color vocabulary. Not red/
  // error-colored on purpose -- going over isn't a failed action, just
  // something worth flagging.
  feedbackOverBreak: {
    color: '#fff',
    backgroundColor: BUTTER,
    fontSize: 13,
    fontFamily: FONT_DISPLAY_BOLD,
    marginTop: 6,
    paddingVertical: 4,
    paddingHorizontal: 12,
    borderRadius: 10,
    textAlign: 'center'
  },
  // Enlarged 2026-10-07 (500 -> 720) to make room for each day's OT amount
  // text alongside the existing time-in/time-out -- on the real Kiosk
  // device (Xiaomi Redmi Pad SE 8.7, portrait 800x1340) the container's own
  // 24px padding leaves ~752px of width, so 720 still fits with a small
  // margin either side. No maxHeight here anymore (dropped 2026-10-20,
  // alongside the switch to a measured cellHeight -- see MIN_CELL_HEIGHT's
  // own comment): that 72%-of-container cap was what used to make a
  // 6-week month's last row need scrolling to reach, since every week
  // rendered at the same height and 6 of them could exceed it. This is a
  // plain View now, not its own ScrollView (see the JSX render comment
  // where it's used) -- the outer scheduleResultScroll is the screen's
  // one safety net if the real measurement + cellHeight calculation ever
  // still comes out too generous, not this.
  calendarWrap: { width: '100%', maxWidth: 720 },
  calendarWeekRow: { flexDirection: 'row', width: '100%', maxWidth: 720 },
  calendarHeaderCell: {
    flex: 1,
    textAlign: 'center',
    color: TEXT_MUTED,
    fontSize: 13,
    fontFamily: FONT_DISPLAY_BOLD,
    paddingBottom: 6,
    // Invisible on an ordinary header cell (no background set here to
    // clip) -- only matters for the Saturday/Sunday tint below, so those
    // two columns' colored header cells round the same way the bordered,
    // rounded day cells beneath them already do, instead of rendering as
    // flat-cornered rectangles that look inconsistent with the grid.
    borderRadius: 6
  },
  // No aspectRatio anymore (dropped 2026-10-20) -- height is set per-cell
  // at render time instead (measured remaining space / weeks.length, see
  // MIN_CELL_HEIGHT's own comment), since a fixed ratio can't adapt to
  // how many weeks THIS month actually has. flex:1 still does the WIDTH sizing here
  // (splits calendarWeekRow's width evenly across 7 cells), unaffected.
  calendarCell: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'flex-start',
    paddingTop: 7,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: SCHEDULE_BORDER,
    backgroundColor: SCHEDULE_ACCENT_BG // real calendar days default to a muted tint; calendarCellWorked (below) brightens the ones with an actual record
  },
  calendarCellBlank: { borderColor: 'transparent', backgroundColor: 'transparent' },
  calendarCellWorked: { backgroundColor: SCHEDULE_CARD, borderColor: SCHEDULE_BORDER }, // days with an actual record stand out against the muted default
  // Weekend tint (2026-10-20, real feedback -- easier to spot Sat/Sun at a
  // glance scanning a month) -- applied by column index (Monday-first, so
  // index 5/6 are always Saturday/Sunday -- see the render loop below),
  // not by re-deriving day-of-week from the date, since the grid's column
  // order already guarantees it. Comes AFTER calendarCellWorked in the
  // style array (so it wins over the plain "has a record" near-white
  // background -- knowing a day is a weekend matters more here than that
  // generic signal, and a worked day's real time-in/out text is still
  // its own obvious "has a record" cue) but BEFORE Holiday/Leave (so a
  // weekend that's also a company Holiday still reads as the Holiday
  // orange, the more specific/important fact).
  calendarCellSaturday: { backgroundColor: CALENDAR_SATURDAY_BG },
  calendarCellSunday: { backgroundColor: CALENDAR_SUNDAY_BG },
  calendarCellHoliday: { backgroundColor: '#FFF3E0', borderColor: '#F5C88F' },
  calendarCellLeave: { backgroundColor: '#FDECEA', borderColor: '#F1B3AB' },
  calendarDayNum: { color: TEXT, fontSize: 15, fontFamily: FONT_BODY_EXTRABOLD },
  // Bumped 11 -> 13, 2026-10-07 (real feedback -- too small to read
  // comfortably on the device) -- kept in sync with calendarOtAmount's own
  // fontSize/fontFamily below on purpose, so time and OT amount read as the
  // same size or they still don't look equal even once both numbers match.
  calendarTime: { color: SCHEDULE_ACCENT_DARK, fontSize: 13, fontFamily: FONT_BODY_BOLD, marginTop: 2 },
  calendarNote: { color: TEXT_MUTED, fontSize: 10, fontFamily: FONT_BODY_BOLD, marginTop: 3, textAlign: 'center', paddingHorizontal: 2 },
  calendarNoteHoliday: { color: '#B8631A' },
  calendarNoteLeave: { color: LATE_RED },
  calendarDotsRow: { flexDirection: 'row', alignItems: 'center', gap: 4, marginTop: 3 },
  calendarDot: { width: 7, height: 7, borderRadius: 3.5 },
  calendarDotLate: { backgroundColor: LATE_RED },
  // Over-break flag (added 2026-10-08) -- a plain dot in BOTH the cell and
  // the legend (unlike OT, which only shows a dot in the legend and real
  // text in the cell) since the employee explicitly asked for just a flag
  // here, never an amount. Reuses BUTTER (the existing amber/orange
  // constant, already used for the OT check-in button elsewhere in this
  // screen) rather than inventing a new color -- safe to share with that
  // unrelated OT button since My Schedule's own OT indicator is SAGE
  // (green) now, not amber; the two never appear side by side.
  calendarDotOverBreak: { backgroundColor: BUTTER },
  // Legend-only now (restored 2026-10-07) -- the actual per-day OT shows
  // the real amount as text (calendarOtAmount below), not this dot; this
  // swatch just explains what the green TEXT means, same role Late's own
  // dot plays, without inventing a fake sample number next to it (see the
  // legend render's own comment for the real incident that caused).
  calendarDotOt: { backgroundColor: SAGE },
  // fontSize/fontFamily deliberately match calendarTime exactly (both
  // bumped together 2026-10-07, real feedback -- was 9/EXTRABOLD here vs
  // 11/BOLD there, too small AND visibly mismatched) so the time and the OT
  // amount read as the same size at a glance.
  calendarOtAmount: { color: SAGE, fontSize: 13, fontFamily: FONT_BODY_BOLD },
  calendarLegend: { flexDirection: 'row', gap: 20, marginTop: 12, justifyContent: 'center' },
  legendItem: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  legendText: { color: TEXT_MUTED, fontSize: 12, fontFamily: FONT_BODY_SEMIBOLD },
  // 2x2 grid of the 4 month-stat boxes (OT/Late/Over Break/Allowance) --
  // see the render comment above for why a grid rather than 4 stacked rows.
  statsGrid: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'space-between', marginTop: 10 },
  statsGridItem: { width: '48%', alignItems: 'center', marginTop: 10 },
  // Label stays small/muted, same visual weight as legendText -- the big
  // number below is the whole point of this callout, not the sentence.
  // textAlign + minHeight added with the 2x2 grid (2026-10-20). minHeight
  // trimmed 32->16 the same day the "this month"/"เดือนนี้" wording was
  // dropped from all 4 labels (real feedback -- redundant on a screen
  // that's already showing one specific month, and dropping it also
  // shortened every label enough that none of them realistically wrap to
  // 2 lines in a 48%-wide box anymore) -- 16 still reserves a touch more
  // than one line's worth as a safety margin, not a bare minimum, so a
  // label that DOES wrap for some reason (a long device font, a future
  // longer translation) still lines up close to its row-mate instead of
  // the old bug this guarded against reappearing. textAlign keeps a
  // wrapped 2nd line centered instead of left-ragged under
  // alignItems:'center' (which only centers the text block as a whole,
  // not each line inside it).
  otSummaryLabel: { color: TEXT_MUTED, fontSize: 12, fontFamily: FONT_BODY_SEMIBOLD, textAlign: 'center', minHeight: 16 },
  // Enlarged 2026-10-08 (was one plain 14px sentence, real feedback -- it
  // read as ordinary body text, not a highlight) -- big, bold, and in the
  // screen's own accent color so this actually draws the eye the way a
  // month-end total should. Shared as-is by all 4 statsGridItem boxes
  // (each call site passes its own `color` now -- see
  // renderMyScheduleStatBox -- OT/Over Break green, Late red, Allowance
  // purple, 2026-10-20) -- "same size as OT" was the explicit ask when
  // Late/Over Break/Allowance were added alongside it. marginTop trimmed
  // 2->0 the same day as minHeight above, same "sit closer to its label"
  // ask.
  otSummaryValue: { fontSize: 30, fontFamily: FONT_DISPLAY_EXTRABOLD, marginTop: 0 },
  // Rendered on all 4 stat boxes (renderMyScheduleStatBox), but only ever
  // has real text on the Allowance box once it has itemized detail to tap
  // into -- small/muted like otSummaryLabel so it doesn't compete with the
  // big number above it. Explicit height (not just marginTop), kept even
  // when empty, is what keeps every box the same total height regardless
  // of which one(s) happen to have a hint this time.
  statsGridTapHint: { color: SCHEDULE_ACCENT_DARK, fontSize: 10, fontFamily: FONT_BODY_SEMIBOLD, marginTop: 4, height: 13 },
  // Late + Over Break's merged box (renderMyScheduleMergedStatBox) --
  // added 2026-11-03 alongside Days Worked, to keep the grid at 2x2 instead
  // of growing to 5 boxes. Two mini-stats side by side under one shared
  // label, each sized down from otSummaryValue/otSummaryLabel so both fit
  // comfortably in one 48%-wide statsGridItem.
  mergedStatRow: { flexDirection: 'row', gap: 18, marginTop: 1 },
  miniStat: { alignItems: 'center' },
  miniStatValue: { fontSize: 20, fontFamily: FONT_DISPLAY_EXTRABOLD },
  miniStatLabel: { fontSize: 10, fontFamily: FONT_BODY_BOLD, marginTop: 1 },
  // Renamed from allowanceModal* 2026-11-14 -- this style set now backs
  // both the Allowance detail modal AND the Unpaid Leave detail modal
  // (KioskScreen's renderMyScheduleMergedStatBox/statsGrid above), which
  // are structurally identical, so one generic set replaces what would
  // otherwise be two near-duplicate copies.
  detailModalBackdrop: {
    flex: 1,
    backgroundColor: 'rgba(80, 58, 46, 0.5)', // TEXT at 50% -- a warm dark overlay rather than plain black, consistent with this app's warm palette elsewhere
    alignItems: 'center',
    justifyContent: 'center',
    padding: 24
  },
  detailModalCard: {
    width: '100%',
    maxWidth: 420,
    maxHeight: '80%',
    backgroundColor: SCHEDULE_CARD,
    borderRadius: 20,
    borderWidth: 1,
    borderColor: SCHEDULE_BORDER,
    padding: 24,
    alignItems: 'center'
  },
  detailModalTitle: { color: TEXT, fontSize: 18, fontFamily: FONT_DISPLAY_BOLD },
  detailModalSubtitle: { color: TEXT_MUTED, fontSize: 13, fontFamily: FONT_BODY_SEMIBOLD, marginTop: 2 },
  // Explicit maxHeight (not just relying on the card's own maxHeight:'80%'
  // further up the tree, which a plain View child wouldn't respect anyway --
  // RN Views default to overflow:'visible') -- bounds this ScrollView so a
  // long itemized list scrolls within the card instead of spilling past it
  // and overlapping the Total row/Close button below.
  detailModalList: { width: '100%', marginTop: 18, maxHeight: 320 },
  detailModalRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: 12,
    paddingVertical: 10,
    borderBottomWidth: 1,
    borderBottomColor: SCHEDULE_BORDER
  },
  detailModalRowLabel: { flex: 1, color: TEXT, fontSize: 14, fontFamily: FONT_BODY_SEMIBOLD },
  detailModalRowAmount: { color: TEXT, fontSize: 14, fontFamily: FONT_BODY_BOLD },
  detailModalTotalRow: {
    width: '100%',
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginTop: 4,
    paddingTop: 12
  },
  detailModalTotalLabel: { color: TEXT_MUTED, fontSize: 13, fontFamily: FONT_BODY_SEMIBOLD },
  // Same accent/size pairing otSummaryValue uses for a month total -- this
  // modal's own total should read with the same weight as the number on
  // the box that opened it.
  detailModalTotalAmount: { color: SCHEDULE_ACCENT_DARK, fontSize: 20, fontFamily: FONT_DISPLAY_EXTRABOLD },
  detailModalCloseButton: {
    marginTop: 20,
    backgroundColor: SCHEDULE_ACCENT_DARK,
    borderRadius: 999,
    paddingVertical: 12,
    paddingHorizontal: 36,
    alignItems: 'center'
  },
  doneButton: {
    marginTop: 24,
    backgroundColor: TEXT,
    borderRadius: 999,
    paddingVertical: 14,
    paddingHorizontal: 48,
    alignItems: 'center'
  },
  buttonText: { color: '#fff', fontSize: 16, fontFamily: FONT_DISPLAY_SEMIBOLD },
  // Separate from buttonText: white against CONFIRM_GREEN's dark, saturated
  // fill (see confirmButton) -- confirmButtonTextDisabled below overrides
  // this back to dark whenever the background switches to the light
  // confirmButtonDisabled fill instead.
  confirmButtonText: { color: '#fff', fontSize: 18, fontFamily: FONT_DISPLAY_EXTRABOLD, textAlign: 'center' },
  // White text only reads against the vivid CONFIRM_GREEN enabled fill --
  // confirmButtonDisabled swaps the background back to a light neutral, so
  // the text needs to swap back to something dark too, or it goes invisible.
  // TEXT (not TEXT_MUTED) specifically -- this needs strong contrast on its
  // own light background, not the softer "de-emphasized" look TEXT_MUTED is
  // for elsewhere in this file.
  confirmButtonTextDisabled: { color: TEXT }
});
