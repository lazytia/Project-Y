"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import type { User } from "firebase/auth";
import { isClosedDate } from "@/lib/holiday-closures";
import { todayISO } from "@/lib/reservations";
import styles from "./ReservationCalendar.module.css";

/**
 * The Reservations page's date picker: a month with each day's guest count
 * under it, so how busy a day is shows before it is opened. Days the
 * restaurant is closed for a holiday read "Closed".
 *
 * Replaces the phone's own date picker, which cannot show anything under a
 * date. Tap a day to choose it, then the tick; Reset goes back to today.
 */

type DayCount = { guests: number; bookings: number };

const WEEKDAYS = ["MON", "TUE", "WED", "THU", "FRI", "SAT", "SUN"];
const MONTHS = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

function monthKey(iso: string): string {
  return iso.slice(0, 7);
}

function shiftMonth(key: string, by: number): string {
  const [y, m] = key.split("-").map(Number);
  const d = new Date(Date.UTC(y, m - 1 + by, 1));
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}`;
}

function daysInMonth(key: string): number {
  const [y, m] = key.split("-").map(Number);
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

/** 0 = Monday … 6 = Sunday, for the 1st of the month. */
function firstWeekday(key: string): number {
  const [y, m] = key.split("-").map(Number);
  return (new Date(Date.UTC(y, m - 1, 1)).getUTCDay() + 6) % 7;
}

async function fetchMonthCounts(
  user: User,
  key: string,
  branch: string,
): Promise<Record<string, DayCount>> {
  const from = `${key}-01`;
  const to = `${key}-${pad(daysInMonth(key))}`;
  const res = await fetch(
    `/api/reservations/day-counts?from=${from}&to=${to}&branch=${encodeURIComponent(branch)}`,
    { cache: "no-store", headers: { Authorization: `Bearer ${await user.getIdToken()}` } },
  );
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data?.error ?? `Failed (${res.status})`);
  return (data?.counts ?? {}) as Record<string, DayCount>;
}

export default function ReservationCalendar({
  user,
  branch,
  value,
  onPick,
  onClose,
}: {
  user: User | null;
  branch: string;
  /** The day the page is showing, YYYY-MM-DD. */
  value: string;
  onPick: (iso: string) => void;
  onClose: () => void;
}) {
  const [month, setMonth] = useState(() => monthKey(value || todayISO()));
  const [chosen, setChosen] = useState(value || todayISO());
  /** Counts by month, so paging back and forth does not ask again. */
  const [counts, setCounts] = useState<Record<string, Record<string, DayCount>>>({});
  const [failed, setFailed] = useState(false);
  const cardRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!user || counts[month]) return;
    let cancelled = false;
    setFailed(false);
    fetchMonthCounts(user, month, branch)
      .then((c) => {
        if (!cancelled) setCounts((prev) => ({ ...prev, [month]: c }));
      })
      .catch(() => {
        if (!cancelled) setFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, [user, month, branch, counts]);

  // A tap outside the card closes it without changing the day.
  useEffect(() => {
    const onDown = (e: MouseEvent | TouchEvent) => {
      if (cardRef.current && !cardRef.current.contains(e.target as Node)) onClose();
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("touchstart", onDown);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("touchstart", onDown);
    };
  }, [onClose]);

  const cells = useMemo(() => {
    const lead = firstWeekday(month);
    const n = daysInMonth(month);
    const out: (string | null)[] = Array.from({ length: lead }, () => null);
    for (let d = 1; d <= n; d += 1) out.push(`${month}-${pad(d)}`);
    return out;
  }, [month]);

  const monthCounts = counts[month];
  const [y, m] = month.split("-").map(Number);
  const today = todayISO();

  return (
    <div className={styles.card} ref={cardRef} role="dialog" aria-label="Pick a date">
      <div className={styles.head}>
        <p className={styles.monthTitle}>
          {MONTHS[m - 1]} {y}
        </p>
        <div className={styles.nav}>
          <button type="button" className={styles.navBtn} onClick={() => setMonth(shiftMonth(month, -1))} aria-label="Previous month">
            <Chevron dir="left" />
          </button>
          <button type="button" className={styles.navBtn} onClick={() => setMonth(shiftMonth(month, 1))} aria-label="Next month">
            <Chevron dir="right" />
          </button>
        </div>
      </div>

      <div className={styles.grid}>
        {WEEKDAYS.map((w) => (
          <span key={w} className={styles.weekday}>
            {w}
          </span>
        ))}
        {cells.map((iso, i) => {
          if (!iso) return <span key={`blank-${i}`} />;
          const day = Number(iso.slice(8));
          const count = monthCounts?.[iso];
          const closed = isClosedDate(iso) && !count;
          const selected = iso === chosen;
          // A day already gone shows its date and guest count in grey-blue, so
          // today and what is still to come stand out; today itself is ringed
          // even when another day is chosen.
          const past = iso < today;
          const cls = [
            styles.day,
            selected ? styles.daySelected : "",
            closed && !selected ? styles.dayClosed : "",
            past && !selected ? styles.dayPast : "",
            iso === today ? styles.dayToday : "",
          ].join(" ");
          return (
            <button key={iso} type="button" className={cls} onClick={() => setChosen(iso)} aria-pressed={selected}>
              <span className={styles.dayNum}>{day}</span>
              {closed ? (
                <span className={styles.closed}>
                  <LockIcon />
                  Closed
                </span>
              ) : count && count.guests > 0 ? (
                <span className={styles.count}>
                  <span className={styles.dotOn} aria-hidden="true" />
                  {count.guests}
                </span>
              ) : (
                <span className={styles.count}>
                  <span className={monthCounts ? styles.dotOff : styles.dotLoading} aria-hidden="true" />
                </span>
              )}
            </button>
          );
        })}
      </div>

      {failed && <p className={styles.error}>Couldn&apos;t load the guest numbers.</p>}

      <div className={styles.foot}>
        <button
          type="button"
          className={styles.resetBtn}
          onClick={() => {
            setChosen(today);
            setMonth(monthKey(today));
          }}
        >
          Reset
        </button>
        <button
          type="button"
          className={styles.doneBtn}
          aria-label="Show this day"
          onClick={() => {
            onPick(chosen);
            onClose();
          }}
        >
          <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <polyline points="5 12.5 10 17.5 19 7" />
          </svg>
        </button>
      </div>
    </div>
  );
}

function Chevron({ dir }: { dir: "left" | "right" }) {
  return (
    <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <polyline points={dir === "left" ? "15 18 9 12 15 6" : "9 18 15 12 9 6"} />
    </svg>
  );
}

function LockIcon() {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <rect x="4" y="10" width="16" height="12" rx="2" />
      <path d="M8 10V7a4 4 0 0 1 8 0v3" fill="none" stroke="currentColor" strokeWidth="2.4" />
    </svg>
  );
}
