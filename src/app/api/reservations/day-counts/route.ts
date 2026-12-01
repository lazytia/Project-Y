import { NextResponse, type NextRequest } from "next/server";
import { callBooking, verifyAuth } from "@/lib/booking-api";

/**
 * GET /api/reservations/day-counts?from=YYYY-MM-DD&to=YYYY-MM-DD&branch=northsydney
 * → { counts: { [date]: { guests, bookings } } }
 *
 * Guests per day for the Reservations page's month calendar. Numbers only;
 * the booking platform leaves out cancelled and no-show bookings, as the day
 * list does. Any signed-in user, like the other reservation reads.
 */
export const dynamic = "force-dynamic";

const ISO = /^\d{4}-\d{2}-\d{2}$/;

export async function GET(req: NextRequest) {
  const auth = await verifyAuth(req);
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });

  const params = new URL(req.url).searchParams;
  const from = params.get("from") ?? "";
  const to = params.get("to") ?? "";
  const branch = params.get("branch") ?? "northsydney";
  if (!ISO.test(from) || !ISO.test(to)) {
    return NextResponse.json({ error: "from and to required (YYYY-MM-DD)" }, { status: 400 });
  }

  const res = await callBooking<{ counts: Record<string, { guests: number; bookings: number }> }>(
    `/reservations/day-counts?from=${from}&to=${to}&branch=${encodeURIComponent(branch)}`,
  );
  if (!res.ok) return NextResponse.json({ error: res.error }, { status: res.status });
  return NextResponse.json(res.data);
}
