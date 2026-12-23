import { NextResponse, type NextRequest } from "next/server";
import { verifyAuth } from "@/lib/booking-api";
import { firstShiftDateOf } from "@/lib/first-shift-server";
import { isOwnerOrChefEmail } from "@/lib/permissions";

/**
 * GET /api/staff/first-shift?uid=<staff_onboarding id>
 * Header: Authorization: Bearer <Firebase ID token>
 *
 * Returns { dateISO: "YYYY-MM-DD" | null } — the first day they clocked in.
 * Owners and chefs, the same people the employee pages open for.
 */
export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  const auth = await verifyAuth(req);
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });
  if (!isOwnerOrChefEmail(auth.email)) {
    return NextResponse.json({ error: "Owners and chefs only." }, { status: 403 });
  }

  const uid = (req.nextUrl.searchParams.get("uid") ?? "").trim();
  if (!uid || uid.includes("/")) {
    return NextResponse.json({ error: "uid is required." }, { status: 400 });
  }

  try {
    return NextResponse.json({ dateISO: await firstShiftDateOf(uid) });
  } catch (err) {
    console.error("[staff/first-shift] failed:", err);
    return NextResponse.json({ error: "Could not read the clock-in records." }, { status: 502 });
  }
}
