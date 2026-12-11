import { NextResponse, type NextRequest } from "next/server";
import { verifyAuth } from "@/lib/booking-api";
import { OWNER_USERNAMES } from "@/lib/permissions";
import { fetchMergedTimesheetShifts } from "@/lib/timesheet-shifts-server";
import { squareEnv } from "@/lib/square";
import { emailToUsername } from "@/lib/username";

/**
 * GET /api/payroll/timesheets?startDate=YYYY-MM-DD&endDate=YYYY-MM-DD
 *
 * Returns timesheet shifts for the UI and payroll push:
 *   1. Square Labor (read-only import — never written back to Square)
 *   2. Local overrides in Firestore `timesheet_edits`
 *   3. App backfills in Firestore `timesheet_extra_shifts`
 *   4. Owner-dismissed Square shifts in `timesheet_dismissed`
 *
 * Owners only, as the pages that read it are. It answered anyone who asked
 * for a while — every shift's times and hourly rate and every name, to an
 * anonymous request — because the middleware lets /api/* through and the
 * owner check only ever ran in the browser.
 */
export const dynamic = "force-dynamic";

/**
 * Square's Labor API is slow and rate-limited, so a range is held briefly and
 * reused. `?fresh=1` skips that: an owner who has just corrected a shift is
 * watching the totals, and replaying a body computed before the correction
 * reads as the save having failed. Callers that just wrote ask for fresh; the
 * result still re-primes the cache for everyone else.
 */
const TIMESHEETS_CACHE_TTL_MS = 90 * 1000;
const timesheetsCache = new Map<
  string,
  { savedAt: number; body: { shifts: unknown[]; teamMembers: Record<string, unknown> } }
>();

export async function GET(req: NextRequest) {
  const auth = await verifyAuth(req);
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });
  if (!OWNER_USERNAMES.has(emailToUsername(auth.email).toLowerCase())) {
    return NextResponse.json({ error: "Owner only." }, { status: 403 });
  }

  const url = new URL(req.url);
  const startDate = url.searchParams.get("startDate") ?? "";
  const endDate = url.searchParams.get("endDate") ?? "";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate) || !/^\d{4}-\d{2}-\d{2}$/.test(endDate)) {
    return NextResponse.json(
      { error: "Pass ?startDate=YYYY-MM-DD&endDate=YYYY-MM-DD" },
      { status: 400 },
    );
  }

  const { locationId, timezone } = squareEnv;
  if (!locationId) {
    return NextResponse.json({ error: "SQUARE_LOCATION_ID not set" }, { status: 500 });
  }

  try {
    const fresh = url.searchParams.get("fresh") === "1";
    const cacheKey = `${startDate}_${endDate}`;
    const hit = timesheetsCache.get(cacheKey);
    if (!fresh && hit && Date.now() - hit.savedAt < TIMESHEETS_CACHE_TTL_MS) {
      return NextResponse.json({
        ...hit.body,
        locationId,
        timezone: timezone ?? "UTC",
      });
    }

    const { shifts, teamMembers } = await fetchMergedTimesheetShifts(startDate, endDate);
    const body = { shifts, teamMembers };
    timesheetsCache.set(cacheKey, { savedAt: Date.now(), body });
    return NextResponse.json({
      ...body,
      locationId,
      timezone: timezone ?? "UTC",
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Timesheet fetch failed.";
    console.error("[payroll/timesheets] failed:", err);
    return NextResponse.json({ error: msg }, { status: 502 });
  }
}
