/**
 * The first day an employee actually turned up, from the clock.
 *
 * Not `startDate`: that is the day the owner typed in when hiring them. This
 * is their earliest Square clock-in at any location, or the earliest shift an
 * owner added to the timesheet by hand where that came sooner. Shifts removed
 * from the timesheet don't count, as they don't anywhere else.
 */
import { adminDb } from "@/lib/firebase-admin";
import { squareClient } from "@/lib/square";
import { fullNameOf } from "@/lib/staff-display";

type SquareMember = {
  id?: string;
  givenName?: string;
  familyName?: string;
  referenceId?: string;
};

const PAGE = 50;

function normalName(name: string): string {
  return name.toLowerCase().replace(/\s+/g, " ").trim();
}

function only<T>(list: T[]): T | null {
  return list.length === 1 ? list[0] : null;
}

async function allSquareMembers(): Promise<SquareMember[]> {
  const out: SquareMember[] = [];
  let cursor: string | undefined;
  do {
    // No status filter: the people this is asked about have left.
    const res = await squareClient.teamMembers.search({ cursor, limit: 200 });
    const page = res as unknown as { teamMembers?: SquareMember[]; cursor?: string };
    out.push(...(page.teamMembers ?? []));
    cursor = page.cursor;
  } while (cursor);
  return out;
}

/**
 * Whose clock-ins are theirs.
 *
 * The explicit link where the record has one, then the 4-digit clock-in code,
 * then their exact name — and the last two only when a single person answers
 * to it. Somebody else's first day is worse than none.
 */
async function resolveTeamMemberId(raw: Record<string, unknown>): Promise<string | null> {
  const linked = typeof raw.squareTeamMemberId === "string" ? raw.squareTeamMemberId.trim() : "";
  if (linked) return linked;

  const members = await allSquareMembers();
  const code = typeof raw.squareStaffId === "string" ? raw.squareStaffId.trim() : "";
  if (code) {
    const sharing = await adminDb()
      .collection("staff_onboarding")
      .where("squareStaffId", "==", code)
      .limit(2)
      .get();
    const match = only(members.filter((m) => (m.referenceId ?? "").trim() === code));
    if (sharing.size === 1 && match?.id) return match.id;
  }

  const name = normalName(fullNameOf(raw));
  if (!name) return null;
  const match = only(
    members.filter((m) => normalName(`${m.givenName ?? ""} ${m.familyName ?? ""}`) === name),
  );
  return match?.id ?? null;
}

async function firstClockIn(teamMemberId: string): Promise<string | null> {
  const dismissed = adminDb().collection("timesheet_dismissed");
  let cursor: string | undefined;
  do {
    const res = await squareClient.labor.shifts.search({
      query: {
        filter: { teamMemberIds: [teamMemberId] },
        sort: { field: "START_AT", order: "ASC" },
      },
      cursor,
      limit: PAGE,
    });
    const page = res as unknown as {
      shifts?: Array<{ id?: string; startAt?: string }>;
      cursor?: string;
    };
    const shifts = (page.shifts ?? []).filter((s) => s.id && s.startAt);
    if (shifts.length > 0) {
      const removed = await adminDb().getAll(...shifts.map((s) => dismissed.doc(s.id as string)));
      const first = shifts.find((_, i) => !removed[i].exists);
      // Square stamps the location's own offset, so this is the local day.
      if (first) return (first.startAt as string).slice(0, 10);
    }
    cursor = page.cursor;
  } while (cursor);
  return null;
}

async function firstAddedShift(teamMemberId: string): Promise<string | null> {
  const snap = await adminDb()
    .collection("timesheet_extra_shifts")
    .where("teamMemberId", "==", teamMemberId)
    .get();
  const days = snap.docs
    .map((d) => String(d.data().dateISO ?? ""))
    .filter((iso) => /^\d{4}-\d{2}-\d{2}$/.test(iso))
    .sort();
  return days[0] ?? null;
}

/** YYYY-MM-DD, or null when no shift of theirs can be found. */
export async function firstShiftDateOf(uid: string): Promise<string | null> {
  const snap = await adminDb().collection("staff_onboarding").doc(uid).get();
  if (!snap.exists) return null;
  const teamMemberId = await resolveTeamMemberId(snap.data() as Record<string, unknown>);
  if (!teamMemberId) return null;
  const days = await Promise.all([firstClockIn(teamMemberId), firstAddedShift(teamMemberId)]);
  return days.filter((d): d is string => !!d).sort()[0] ?? null;
}
