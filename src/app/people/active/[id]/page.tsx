"use client";

import { useEffect, useMemo, useState } from "react";
import { useParams, useRouter } from "next/navigation";
import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  writeBatch,
  type Timestamp,
} from "firebase/firestore";
import { getDb } from "@/lib/firebase";
import { useAuth } from "@/components/AuthProvider";
import EditableDateRow from "@/components/EditableDateRow";
import { useBackToDashboard } from "@/hooks/useBackToDashboard";
import { isOwner, isChef, isStrictOwner } from "@/lib/permissions";
import { ROUTES } from "@/lib/routes";
import { isReadyToTerminate, noticeDaysFromToday, noticeLastWorkingDay } from "@/lib/notice-last-day";
import {
  ratesOn,
  readStaffRates,
  upcomingRateChanges,
  type RateChange,
  type StaffRates,
} from "@/lib/staff-rates";
import { readRateHistory, type RateHistoryRow } from "@/lib/rate-history";
import { removeRateChange, saveRateChange } from "@/lib/rate-change-store";
import { addDaysISO, sydneyTodayKey } from "@/lib/sydney-date";
import { todayIso } from "@/lib/staff-display";
import { archiveStaffRecord } from "@/lib/staff-archive";
import {
  TERMINATE_REQUEST_FIELD,
  declineOwnerRequest,
  readOwnerRequest,
  requestStaffTerminate,
  type OwnerRequest,
} from "@/lib/staff-owner-requests";
import { actorNameOf } from "@/lib/permissions";
import { LEAVING_REASONS, leavingReasonLabel, terminateStaff } from "@/lib/terminate-staff";
import { personalEmailOf } from "@/lib/username";
import { VISA_WINDOW_DAYS } from "@/lib/hr-windows";
import { ONBOARDING_STEP_ICONS } from "@/lib/onboarding-steps";
import {
  ONBOARDING_SECTIONS,
  collectDocuments,
  isSectionSubmitted,
  readPolicySignatures,
  readTfnDeclaration,
  type PolicySignature,
  type SectionKey,
  type TfnDeclaration,
} from "@/lib/onboarding-review";
import CalendarPicker from "@/components/CalendarPicker";
import { OnboardingSectionModal } from "@/components/OnboardingSectionModal";
import PayDetails from "./PayDetails";
import Splash from "@/components/Splash";
import styles from "./page.module.css";

type Personal = {
  firstName: string;
  lastName: string;
  preferredName: string;
  dateOfBirth: string;
  gender: string;
  email: string;
};

type BankSuper = {
  bsb?: string;
  accountNumber?: string;
  accountName?: string;
  superFundName?: string;
  usi?: string;
  memberNumber?: string;
};

type ActiveNotice = {
  id: string;
  noticeGivenDate: string;
  lastWorkingDay: string;
  reasonForLeaving: string;
  reasonForLeavingOther: string;
  rehireEligible: string;
  managerNotes: string;
};

type Staff = {
  uid: string;
  name: string;
  positionLabel: string;
  /** The rates in force today. */
  weekdayRate: number | null;
  saturdayRate: number | null;
  /** Today's rates plus every scheduled change, so upcoming ones can be shown
   *  next to what they replace. */
  rates: StaffRates;
  /** Training, then the standard rate, then each change that has started. */
  rateHistory: RateHistoryRow[];
  startDate: Date | null;
  visaExpiry: Date | null;
  visaType: string;
  phone: string;
  /** How far through onboarding they have got, or null on rows written
   *  before the field existed. */
  completedStep: number | null;
  personal: Personal;
  tfn: TfnDeclaration;
  taxFileNumber: string;
  signatureDataUrl: string;
  bank: BankSuper;
  policies: PolicySignature[];
  documents: { label: string; url: string }[];
  isReactivated: boolean;
  rehireDate: string;
  reactivatedAt: Date | null;
  employmentType: string;
  workLocation: string;
  reportsTo: string;
  previousTermination: {
    lastWorkingDate: string;
    noticeGivenDate: string;
    terminationReason: string;
    terminatedByName: string;
    terminatedAt: string;
  } | null;
};

const EMPLOYMENT_POSITIONS = ["Hall Staff", "Kitchen Staff", "Hall Manager", "Chef"] as const;
const EMPLOYMENT_VISA_TYPES = ["Student", "Resident", "Working Holiday"] as const;
const EMPLOYMENT_TYPES = ["Casual", "Part-time", "Full-time"] as const;
const WORK_LOCATIONS = ["Hall", "Kitchen"] as const;

function tsToDate(v: unknown): Date | null {
  if (!v) return null;
  if (v instanceof Date) return v;
  if (typeof v === "string") {
    const [y, m, d] = v.split("-").map(Number);
    if (y && m && d) return new Date(y, m - 1, d, 12);
    const parsed = new Date(v);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  }
  if (typeof v === "object" && v !== null && "toDate" in v) {
    try {
      return (v as Timestamp).toDate();
    } catch {
      return null;
    }
  }
  return null;
}

function daysFromToday(d: Date | null): number | null {
  if (!d) return null;
  const now = new Date();
  now.setHours(0, 0, 0, 0);
  const target = new Date(d);
  target.setHours(0, 0, 0, 0);
  return Math.round((target.getTime() - now.getTime()) / 86_400_000);
}

function fmtDate(d: Date | null | undefined): string {
  if (!d) return "—";
  return d.toLocaleDateString("en-AU", { day: "numeric", month: "short", year: "numeric" });
}

/** "25 Jul 2026 (Fri)" — used inside the notice information rows so the
 *  owner can double-check the day of the week without a mental map. */
function fmtDateWithDay(iso: string): string {
  if (!iso) return "—";
  const [y, m, d] = iso.split("-").map(Number);
  if (!y || !m || !d) return iso;
  const date = new Date(y, m - 1, d);
  const main = date.toLocaleDateString("en-AU", { day: "numeric", month: "short", year: "numeric" });
  const dow = date.toLocaleDateString("en-AU", { weekday: "short" });
  return `${main} (${dow})`;
}

function isoToDate(iso: string): Date {
  const [y, m, d] = iso.split("-").map(Number);
  return new Date(y, m - 1, d);
}

/** "14 Nov 2026". */
function fmtIso(iso: string): string {
  return fmtDate(isoToDate(iso));
}

/** Name recorded against a change the signed-in person makes. */
function actorName(user: { displayName?: string | null; email?: string | null } | null): string {
  return user?.displayName?.trim() || (user?.email ? user.email.split("@")[0] : "Owner");
}

function daysBetween(fromISO: string): number | null {
  if (!fromISO) return null;
  const [y, m, d] = fromISO.split("-").map(Number);
  if (!y || !m || !d) return null;
  const target = new Date(y, m - 1, d);
  target.setHours(0, 0, 0, 0);
  const now = new Date();
  now.setHours(0, 0, 0, 0);
  return Math.round((target.getTime() - now.getTime()) / 86_400_000);
}

function initialsOf(name: string): string {
  const parts = name.split(/\s+/).filter(Boolean);
  if (parts.length >= 2) return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
  return name.slice(0, 2).toUpperCase();
}

function positionLabelOf(raw: Record<string, unknown>): string {
  const custom = String(raw.position ?? "").trim();
  if (custom) return custom;
  const p = custom.toLowerCase();
  const role = String(raw.role ?? "").toLowerCase();
  if (role === "chef" || p.includes("kitchen")) return "Kitchen Staff";
  if (p.includes("hall") || role === "manager") return "Hall Staff";
  return "Staff";
}

function strField(raw: Record<string, unknown>, key: string): string {
  const v = raw[key];
  return typeof v === "string" ? v.trim() : "";
}

function workLocationOf(raw: Record<string, unknown>): string {
  const loc = strField(raw, "workLocation");
  if (loc) return loc;
  const pos = strField(raw, "position").toLowerCase();
  if (pos.includes("kitchen")) return "Kitchen";
  if (pos.includes("hall")) return "Hall";
  return "";
}

function reportsToOf(raw: Record<string, unknown>): string {
  return (
    strField(raw, "reportsTo") ||
    strField(raw, "approvedByName") ||
    strField(raw, "reactivatedByName") ||
    ""
  );
}

function displayOrDash(value: string): string {
  return value.trim() || "—";
}

function fullNameOf(raw: Record<string, unknown>): string {
  const fn = typeof raw.fullName === "string" ? raw.fullName.trim() : "";
  if (fn) return fn;
  const f = typeof raw.firstName === "string" ? raw.firstName.trim() : "";
  const l = typeof raw.lastName === "string" ? raw.lastName.trim() : "";
  if (f || l) return [f, l].filter(Boolean).join(" ");
  const email = typeof raw.email === "string" ? raw.email : "";
  const at = email.indexOf("@");
  const user = at === -1 ? email : email.slice(0, at);
  return user ? user.charAt(0).toUpperCase() + user.slice(1) : "Unknown";
}

/** Best effort — the visa type isn't captured explicitly today, so infer
 *  it from a `visaType` field if present and otherwise leave blank. */

function visaTypeOf(raw: Record<string, unknown>): string {
  if (typeof raw.visaType === "string" && raw.visaType.trim()) return raw.visaType.trim();
  if (typeof raw.visa === "string" && raw.visa.trim()) return raw.visa.trim();
  return "—";
}

export default function EmployeeDetailPage() {
  const router = useRouter();
  const goBack = useBackToDashboard();
  const params = useParams<{ id: string }>();
  const { user, loading: authLoading } = useAuth();
  const allowed = isOwner(user) || isChef(user);
  /**
   * Ending an employment is the owners'. The head chef reaches this page and
   * knows before anyone when somebody is finishing, so the button is still
   * his — it asks an owner instead of doing it.
   */
  const canTerminate = isStrictOwner(user);
  const terminateLabel = canTerminate ? "Terminate Employee" : "Request Terminate";
  const terminateShort = canTerminate ? "Terminated" : "Request Terminate";

  const [staff, setStaff] = useState<Staff | null>(null);
  const [notFound, setNotFound] = useState(false);
  const [notice, setNotice] = useState<ActiveNotice | null>(null);
  const [cancellingNotice, setCancellingNotice] = useState(false);
  const [openDoc, setOpenDoc] = useState<SectionKey | null>(null);
  const [terminateOpen, setTerminateOpen] = useState(false);
  const [terminating, setTerminating] = useState(false);
  /** A termination the kitchen has asked an owner to carry out. */
  const [terminateRequest, setTerminateRequest] = useState<OwnerRequest | null>(null);
  const [termDetailsOpen, setTermDetailsOpen] = useState(false);
  const [employmentEditing, setEmploymentEditing] = useState(false);
  const [savingEmployment, setSavingEmployment] = useState(false);
  const [editRehireDate, setEditRehireDate] = useState("");
  const [editPosition, setEditPosition] = useState("");
  const [editVisaType, setEditVisaType] = useState("");
  const [editWorkLocation, setEditWorkLocation] = useState("");
  const [editEmploymentType, setEditEmploymentType] = useState("");
  const [editRate, setEditRate] = useState("");
  const [editReportsTo, setEditReportsTo] = useState("");
  /** Date of the scheduled change being cancelled, while it is. */
  const [cancellingRate, setCancellingRate] = useState<string | null>(null);
  const [calRehireOpen, setCalRehireOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);

  useEffect(() => {
    if (authLoading) return;
    if (!allowed) router.replace(ROUTES.home);
  }, [allowed, authLoading, router]);

  useEffect(() => {
    if (!allowed) return;
    const id = params?.id;
    if (!id) return;
    let cancelled = false;

    (async () => {
      try {
        const snap = await getDoc(doc(getDb(), "staff_onboarding", id));
        if (!snap.exists()) {
          if (!cancelled) setNotFound(true);
          return;
        }
        const raw = snap.data() as Record<string, unknown>;
        if (String(raw.status ?? "").toLowerCase() === "terminated") {
          router.replace(`/people/terminated/${id}`);
          return;
        }

        if (!cancelled) setTerminateRequest(readOwnerRequest(raw, TERMINATE_REQUEST_FIELD));

        const prevRaw = (raw.previousTermination ?? null) as Record<string, unknown> | null;
        const previousTermination = prevRaw
          ? {
              lastWorkingDate: String(prevRaw.lastWorkingDate ?? ""),
              noticeGivenDate: String(prevRaw.noticeGivenDate ?? ""),
              terminationReason: String(prevRaw.terminationReason ?? ""),
              terminatedByName: String(prevRaw.terminatedByName ?? ""),
              terminatedAt: String(prevRaw.terminatedAt ?? ""),
            }
          : null;
        const rehireDate = typeof raw.rehireDate === "string" ? raw.rehireDate : "";
        const reactivatedAt = tsToDate(raw.reactivatedAt);
        const isReactivated = !!rehireDate || !!reactivatedAt;

        const rates = readStaffRates(raw);

        const bank = (raw.bankSuper ?? {}) as BankSuper;
        const documents = (raw.documents ?? {}) as Record<string, unknown>;
        // Read through the shared reader, not by hand: this page hands `staff`
        // straight to OnboardingSectionModal, which now shows the whole
        // declaration, and a private copy of the field names here would be a
        // second answer to what the employee wrote.
        const tfn = readTfnDeclaration(raw);
        const tfnBlock = (raw.tfn ?? {}) as Record<string, unknown>;
        const signatureDataUrl =
          typeof tfnBlock.signatureDataUrl === "string" ? tfnBlock.signatureDataUrl : "";

        const built: Staff = {
          uid: snap.id,
          name: fullNameOf(raw),
          positionLabel: positionLabelOf(raw),
          weekdayRate: rates.weekday,
          saturdayRate: rates.saturday,
          rates,
          rateHistory: readRateHistory(raw),
          startDate: tsToDate(raw.startDate),
          visaExpiry: tsToDate(documents.visaExpiry ?? raw.visaExpiry ?? null),
          visaType: visaTypeOf(raw),
          phone: typeof raw.mobileNumber === "string" ? raw.mobileNumber : "",
          completedStep: typeof raw.completedStep === "number" ? raw.completedStep : null,
          personal: {
            firstName: strField(raw, "firstName"),
            lastName: strField(raw, "lastName"),
            preferredName: strField(raw, "preferredName"),
            dateOfBirth: strField(raw, "dateOfBirth"),
            gender: strField(raw, "gender"),
            email: personalEmailOf(raw),
          },
          tfn,
          taxFileNumber: tfn.taxFileNumber,
          signatureDataUrl,
          bank,
          policies: readPolicySignatures(raw),
          documents: collectDocuments(raw),
          isReactivated,
          rehireDate,
          reactivatedAt,
          employmentType: strField(raw, "employmentType"),
          workLocation: workLocationOf(raw),
          reportsTo: reportsToOf(raw),
          previousTermination,
        };

        if (!cancelled) setStaff(built);

        // Notice given — one active row per employee (they only appear on
        // Active while the notice is open, so we take the most recent).
        try {
          const noticeSnap = await getDocs(
            query(collection(getDb(), "notice_given"), where("employeeUid", "==", id)),
          );
          const notices = noticeSnap.docs
            .map((d) => {
              const data = d.data() as Record<string, unknown>;
              // The form calls the field "Final Shift Date" and persists it
              // as `finalShiftDate` — that's the real "last working day"
              // for the countdown. Older rows may only carry the legacy
              // `lastWorkingDay` string, so fall back to it if needed.
              const finalShift = typeof data.finalShiftDate === "string" ? data.finalShiftDate : "";
              const legacyLast = typeof data.lastWorkingDay === "string" ? data.lastWorkingDay : "";
              const lastDay = noticeLastWorkingDay({ finalShiftDate: finalShift, lastWorkingDay: legacyLast });
              return {
                id: d.id,
                noticeGivenDate: typeof data.noticeGivenDate === "string" ? data.noticeGivenDate : "",
                lastWorkingDay: lastDay,
                reasonForLeaving: typeof data.reasonForLeaving === "string" ? data.reasonForLeaving : "",
                reasonForLeavingOther: typeof data.reasonForLeavingOther === "string" ? data.reasonForLeavingOther : "",
                rehireEligible: typeof data.rehireEligible === "string" ? data.rehireEligible : "",
                managerNotes: typeof data.managerNotes === "string" ? data.managerNotes : "",
              } satisfies ActiveNotice;
            })
            // Newest first — the most recent notice is authoritative.
            .sort((a, b) => (b.noticeGivenDate || "").localeCompare(a.noticeGivenDate || ""));
          if (!cancelled) setNotice(notices[0] ?? null);
        } catch {
          /* leave notice null */
        }
      } catch {
        if (!cancelled) setNotFound(true);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [allowed, params?.id]);

  useEffect(() => {
    if (!openDoc) return;
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = prev;
    };
  }, [openDoc]);

  useEffect(() => {
    if (!openDoc) return;
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") setOpenDoc(null);
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [openDoc]);

  const visaDays = useMemo(() => daysFromToday(staff?.visaExpiry ?? null), [staff]);
  const noticeDaysRemaining = useMemo(
    () => (notice ? noticeDaysFromToday(notice.lastWorkingDay) : null),
    [notice],
  );
  const readyToTerminate = useMemo(
    () => (notice ? isReadyToTerminate(notice.lastWorkingDay) : false),
    [notice],
  );

  /**
   * The same modal, two outcomes.
   *
   * An owner ends the employment. Anyone else — the head chef is the one who
   * has it — is asking an owner to, and the last day they picked travels with
   * the request so the owner is answering a specific proposal rather than a
   * vague one.
   */
  /**
   * The owner's two answers to a termination the kitchen has asked for.
   *
   * Agreeing goes through the same termination the modal does, on the last
   * day that was proposed — the owner is answering that proposal, so there is
   * nothing left to pick. Keeping closes the request on the record rather
   * than erasing it: that it was raised, and refused, is worth having.
   */
  async function handleApproveTerminateRequest() {
    if (!staff || !terminateRequest || terminating) return;
    const lastDay = terminateRequest.lastWorkingDay;
    const ok = window.confirm(
      `Terminate ${staff.name}?\n\n` +
        `Last working day: ${lastDay || "not given"}.\n\n` +
        "Their record moves to Terminated and their login stops working at once.",
    );
    if (!ok) return;
    // The request holds the reason as its label; split "Other — …" back apart.
    const asked = terminateRequest.reason || leavingReasonLabel(notice?.reasonForLeaving ?? "", notice?.reasonForLeavingOther ?? "");
    const other = asked.startsWith("Other — ") ? asked.slice("Other — ".length) : "";
    await handleConfirmTermination(lastDay || todayIso(), other ? "Other" : asked, other);
  }

  async function handleKeepAfterRequest() {
    if (!staff || terminating) return;
    setTerminating(true);
    try {
      await declineOwnerRequest({
        db: getDb(),
        uid: staff.uid,
        field: TERMINATE_REQUEST_FIELD,
        actor: user,
      });
      setTerminateRequest((prev) =>
        prev
          ? { ...prev, status: "declined", decidedAt: new Date(), decidedByName: actorNameOf(user) }
          : prev,
      );
    } catch {
      alert("Could not close the request. Please try again.");
    } finally {
      setTerminating(false);
    }
  }

  /** Correct the day the notice was given, on the notice itself. */
  async function handleSaveNoticeGivenDate(iso: string) {
    if (!notice) return;
    await updateDoc(doc(getDb(), "notice_given", notice.id), {
      noticeGivenDate: iso,
      updatedAt: serverTimestamp(),
    });
    setNotice((prev) => (prev ? { ...prev, noticeGivenDate: iso } : prev));
  }

  async function handleConfirmTermination(lastDayISO: string, reason: string, reasonOther: string) {
    if (!staff || terminating) return;
    setTerminating(true);
    // The reason as chosen in the dialog, which starts from the notice's.
    const withReason = { ...(notice ?? {}), reasonForLeaving: reason, reasonForLeavingOther: reasonOther };
    try {
      if (!canTerminate) {
        await requestStaffTerminate({
          db: getDb(),
          uid: staff.uid,
          staffName: staff.name,
          reason: leavingReasonLabel(reason, reasonOther),
          lastWorkingDay: lastDayISO,
          actor: user,
        });
        setTerminateRequest({
          status: "pending",
          requestedAt: new Date(),
          requestedByName: actorNameOf(user),
          reason: leavingReasonLabel(reason, reasonOther),
          lastWorkingDay: lastDayISO,
          decidedAt: null,
          decidedByName: "",
        });
        setTerminateOpen(false);
        setTerminating(false);
        return;
      }
      // The record moves to Terminated, the notice counting down to today is
      // cleared, and the login stops working — all three in lib/terminate-staff,
      // which the notice screen terminates through as well.
      await terminateStaff({
        db: getDb(),
        uid: staff.uid,
        lastWorkingDayISO: lastDayISO,
        notice: withReason,
        actor: user,
      });
      setTerminateOpen(false);
      router.push("/people/active");
    } catch (err) {
      console.error("[terminate] failed:", err);
      alert(err instanceof Error ? err.message : "Failed to terminate. Please try again.");
      setTerminating(false);
    }
  }

  async function handleDeleteEmployee() {
    if (!staff || deleting) return;
    setMenuOpen(false);
    const ok = window.confirm(
      `Delete ${staff.name}'s record?\n\nThe record comes off every list and any open notice goes with it. Their HR notes stay on file. A copy is filed where an owner can get it back. Use this only for mistakes; use "Terminate" for real departures.`,
    );
    if (!ok) return;
    setDeleting(true);
    try {
      const db = getDb();
      // The copy goes first: a record that cannot be archived is one that
      // must not be deleted. See lib/staff-archive.
      await archiveStaffRecord(db, staff.uid, user, "active-employee");
      // An open notice is a countdown that means nothing without them, so it
      // goes. HR notes do not: they are the record of what happened, which
      // has to outlast the employee, and the archive copy above holds only
      // the staff document — deleting them here lost them for good. Each note
      // carries the employee's name, so it still reads on HR Notes.
      const noticeSnap = await getDocs(
        query(collection(db, "notice_given"), where("employeeUid", "==", staff.uid)),
      );
      if (!noticeSnap.empty) {
        const batch = writeBatch(db);
        noticeSnap.docs.forEach((d) => batch.delete(d.ref));
        await batch.commit();
      }
      await deleteDoc(doc(db, "staff_onboarding", staff.uid));
      router.push("/people/active");
    } catch (err) {
      console.error("[delete-employee] failed:", err);
      alert("Failed to delete. Please try again.");
      setDeleting(false);
    }
  }

  /** Take an upcoming change off. The rates it would have replaced stay. */
  async function handleCancelRateChange(change: RateChange) {
    if (!staff || cancellingRate) return;
    const ok = window.confirm(
      `Cancel the rate change scheduled for ${fmtIso(change.effectiveFrom)}?`,
    );
    if (!ok) return;
    setCancellingRate(change.effectiveFrom);
    try {
      await removeRateChange(staff.uid, change.effectiveFrom);
      const changes = staff.rates.changes.filter((c) => c.effectiveFrom !== change.effectiveFrom);
      const rates: StaffRates = {
        ...ratesOn({ base: staff.rates.base, changes }, sydneyTodayKey()),
        base: staff.rates.base,
        changes,
      };
      setStaff({ ...staff, rates, weekdayRate: rates.weekday, saturdayRate: rates.saturday });
    } catch (err) {
      console.error("[rate-change] cancel failed:", err);
      alert("Failed to cancel the rate change. Please try again.");
    } finally {
      setCancellingRate(null);
    }
  }

  function startEmploymentEdit() {
    if (!staff) return;
    setEditRehireDate(staff.rehireDate || todayIso());
    setEditPosition(
      EMPLOYMENT_POSITIONS.includes(staff.positionLabel as (typeof EMPLOYMENT_POSITIONS)[number])
        ? staff.positionLabel
        : EMPLOYMENT_POSITIONS[0],
    );
    setEditVisaType(
      EMPLOYMENT_VISA_TYPES.includes(staff.visaType as (typeof EMPLOYMENT_VISA_TYPES)[number])
        ? staff.visaType
        : EMPLOYMENT_VISA_TYPES[0],
    );
    setEditWorkLocation(
      WORK_LOCATIONS.includes(staff.workLocation as (typeof WORK_LOCATIONS)[number])
        ? staff.workLocation
        : WORK_LOCATIONS[0],
    );
    setEditEmploymentType(
      EMPLOYMENT_TYPES.includes(staff.employmentType as (typeof EMPLOYMENT_TYPES)[number])
        ? staff.employmentType
        : EMPLOYMENT_TYPES[0],
    );
    setEditRate(staff.weekdayRate != null ? String(staff.weekdayRate) : "");
    setEditReportsTo(staff.reportsTo || "");
    setEmploymentEditing(true);
  }

  async function handleSaveEmployment() {
    if (!staff || savingEmployment) return;
    const parsedRate = parseFloat(editRate);
    if (Number.isNaN(parsedRate) || parsedRate <= 0) {
      alert("Please enter a valid rate.");
      return;
    }
    setSavingEmployment(true);
    try {
      // Once a scheduled change has started, it — not `weekdayRate` — is what
      // pays today, so a new rate typed here has to become a change from
      // today; written over `weekdayRate` it would never be paid.
      const today = sydneyTodayKey();
      const rateViaChange =
        parsedRate !== staff.weekdayRate &&
        staff.rates.changes.some((c) => c.effectiveFrom <= today);
      await setDoc(
        doc(getDb(), "staff_onboarding", staff.uid),
        {
          rehireDate: editRehireDate,
          position: editPosition,
          visaType: editVisaType,
          workLocation: editWorkLocation,
          employmentType: editEmploymentType,
          // Same field the timesheets read — otherwise editing here would
          // leave them still paying the old rate. `trainingRate` is
          // deliberately not written: this field is the ongoing rate, and
          // overwriting the training rate with it used to wipe out what the
          // person was actually hired on and silence the wage-increase
          // reminder that compares the two.
          ...(rateViaChange ? {} : { weekdayRate: parsedRate, afterTrainingRate: parsedRate }),
          reportsTo: editReportsTo.trim(),
          updatedAt: serverTimestamp(),
        },
        { merge: true },
      );
      if (rateViaChange) {
        await saveRateChange(
          staff.uid,
          { effectiveFrom: today, weekday: parsedRate, saturday: staff.saturdayRate },
          { scheduledBy: actorName(user) },
        );
      }
      setStaff({
        ...staff,
        rehireDate: editRehireDate,
        positionLabel: editPosition,
        visaType: editVisaType,
        workLocation: editWorkLocation,
        employmentType: editEmploymentType,
        weekdayRate: parsedRate,
        reportsTo: editReportsTo.trim(),
      });
      setEmploymentEditing(false);
    } catch (err) {
      console.error("[employment] save failed:", err);
      alert("Failed to save employment details.");
    } finally {
      setSavingEmployment(false);
    }
  }

  async function handleCancelNotice() {
    if (!notice || cancellingNotice) return;
    const ok = window.confirm(
      "Cancel this notice? The employee will move back to Active status.",
    );
    if (!ok) return;
    setCancellingNotice(true);
    try {
      await deleteDoc(doc(getDb(), "notice_given", notice.id));
      setNotice(null);
    } catch (err) {
      console.error("[notice-given] cancel failed:", err);
      alert("Failed to cancel notice. Please try again.");
    } finally {
      setCancellingNotice(false);
    }
  }

  if (authLoading || !allowed) return <Splash />;

  if (notFound) {
    return (
      <div className={styles.page}>
        <TopBar onBack={goBack} />
        <p className={styles.notFound}>This employee record no longer exists.</p>
      </div>
    );
  }

  if (!staff) return <Splash label="Loading…" />;

  const visaWarn = visaDays !== null && visaDays >= 0 && visaDays <= VISA_WINDOW_DAYS;
  const hasNotice = notice !== null;
  const reasonDisplay =
    notice?.reasonForLeaving === "Other" && notice.reasonForLeavingOther
      ? `Other — ${notice.reasonForLeavingOther}`
      : notice?.reasonForLeaving || "—";

  const reactivatedOnDisplay = staff.reactivatedAt
    ? fmtDateWithDay(
        `${staff.reactivatedAt.getFullYear()}-${String(staff.reactivatedAt.getMonth() + 1).padStart(2, "0")}-${String(staff.reactivatedAt.getDate()).padStart(2, "0")}`,
      )
    : fmtDateWithDay(staff.rehireDate);
  const prevTerm = staff.previousTermination;
  const prevTerminatedDisplay = prevTerm?.terminatedAt
    ? fmtDateWithDay(prevTerm.terminatedAt)
    : "—";

  const upcomingChanges = upcomingRateChanges(staff.rates);

  // Drives the pay shown on /payroll/timesheets for this employee. Rates are
  // changed by scheduling, never typed over: a pay week can straddle the day
  // a raise starts, and each shift is paid at the rate of the day it was worked.
  const rateCard = (
    <PayDetails
      weekdayRate={staff.weekdayRate}
      saturdayRate={staff.saturdayRate}
      upcoming={upcomingChanges.map((change) => ({
        change,
        before: ratesOn(staff.rates, addDaysISO(change.effectiveFrom, -1)),
      }))}
      history={staff.rateHistory}
      cancelling={cancellingRate}
      onSchedule={() => router.push(`/people/active/${staff.uid}/rate-change`)}
      onEdit={(change) =>
        router.push(
          `/people/active/${staff.uid}/rate-change?from=${encodeURIComponent(change.effectiveFrom)}`,
        )
      }
      onCancel={(change) => void handleCancelRateChange(change)}
    />
  );

  return (
    <div className={styles.page}>
      <TopBar
        onBack={goBack}
        menuOpen={menuOpen}
        onToggleMenu={() => setMenuOpen((v) => !v)}
        onDelete={
          // Owners only: a deleted record takes its HR notes and notice with
          // it, and the head chef had this until two were lost on 2026-11-25.
          // Passing nothing takes the whole menu away.
          isStrictOwner(user) ? handleDeleteEmployee : undefined
        }
        deleting={deleting}
      />

      {staff.isReactivated ? (
        <>
          <section className={styles.profileCard}>
            <div className={`${styles.profileTop} ${styles.profileTopReactivated}`}>
              <div className={styles.avatarWrap} aria-hidden="true">
                <div className={styles.avatar}>{initialsOf(staff.name)}</div>
                <span className={`${styles.avatarDot} ${styles.avatarDotNotice}`} />
              </div>
              <div className={styles.profileMain}>
                <h2 className={styles.profileName}>{staff.name}</h2>
                <p className={styles.profilePos}>{staff.positionLabel}</p>
                <span className={styles.activePill}>Active</span>
              </div>
              <div className={styles.reactivatedOn}>
                <p className={styles.reactivatedOnLabel}>Reactivated on</p>
                <p className={styles.reactivatedOnDate}>{reactivatedOnDisplay}</p>
              </div>
            </div>
          </section>

          {rateCard}

          {staff.phone && (
            <button
              type="button"
              className={styles.linkRow}
              onClick={() => window.open(`tel:${staff.phone.replace(/\s/g, "")}`, "_self")}
            >
              <span className={styles.linkRowIcon} aria-hidden="true"><PhoneIcon /></span>
              <span className={styles.linkRowLabel}>Phone</span>
              <span className={styles.linkRowValue}>{staff.phone}</span>
              <span className={styles.chev} aria-hidden="true">›</span>
            </button>
          )}

          <p className={styles.sectionLabel}>EMPLOYMENT INFORMATION</p>
          <section className={styles.employmentCard}>
            {employmentEditing ? (
              <>
                <EmploymentEditRow label="Rehire Date">
                  <button
                    type="button"
                    className={styles.employmentDateBtn}
                    onClick={() => setCalRehireOpen(true)}
                  >
                    <CalendarMiniIcon />
                    {fmtDateWithDay(editRehireDate)}
                  </button>
                </EmploymentEditRow>
                <EmploymentEditRow label="Position">
                  <select
                    className={styles.employmentSelect}
                    value={editPosition}
                    onChange={(e) => setEditPosition(e.target.value)}
                  >
                    {EMPLOYMENT_POSITIONS.map((p) => (
                      <option key={p} value={p}>{p}</option>
                    ))}
                  </select>
                </EmploymentEditRow>
                <EmploymentEditRow label="Visa Type">
                  <select
                    className={styles.employmentSelect}
                    value={editVisaType}
                    onChange={(e) => setEditVisaType(e.target.value)}
                  >
                    {EMPLOYMENT_VISA_TYPES.map((v) => (
                      <option key={v} value={v}>{v}</option>
                    ))}
                  </select>
                </EmploymentEditRow>
                <EmploymentEditRow label="Work Location">
                  <select
                    className={styles.employmentSelect}
                    value={editWorkLocation}
                    onChange={(e) => setEditWorkLocation(e.target.value)}
                  >
                    {WORK_LOCATIONS.map((l) => (
                      <option key={l} value={l}>{l}</option>
                    ))}
                  </select>
                </EmploymentEditRow>
                <EmploymentEditRow label="Employment Type">
                  <select
                    className={styles.employmentSelect}
                    value={editEmploymentType}
                    onChange={(e) => setEditEmploymentType(e.target.value)}
                  >
                    {EMPLOYMENT_TYPES.map((t) => (
                      <option key={t} value={t}>{t}</option>
                    ))}
                  </select>
                </EmploymentEditRow>
                <EmploymentEditRow label="Rate">
                  <div className={styles.employmentRateRow}>
                    <input
                      type="number"
                      className={styles.employmentInput}
                      value={editRate}
                      onChange={(e) => setEditRate(e.target.value)}
                      min="0"
                      step="0.01"
                    />
                    <span className={styles.employmentRateSuffix}>per hour</span>
                  </div>
                </EmploymentEditRow>
                <EmploymentEditRow label="Reports To" last>
                  <input
                    type="text"
                    className={styles.employmentInput}
                    value={editReportsTo}
                    onChange={(e) => setEditReportsTo(e.target.value)}
                    placeholder="Manager name"
                  />
                </EmploymentEditRow>
                <div className={styles.employmentEditActions}>
                  <button
                    type="button"
                    className={styles.employmentCancelBtn}
                    onClick={() => setEmploymentEditing(false)}
                    disabled={savingEmployment}
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    className={styles.employmentSaveBtn}
                    onClick={handleSaveEmployment}
                    disabled={savingEmployment}
                  >
                    {savingEmployment ? "Saving…" : "Save"}
                  </button>
                </div>
              </>
            ) : (
              <>
                <EmploymentRow label="Rehire Date" value={fmtDateWithDay(staff.rehireDate)} accent />
                <EmploymentRow label="Position" value={displayOrDash(staff.positionLabel)} />
                <EmploymentRow label="Visa Type" value={displayOrDash(staff.visaType)} />
                <EmploymentRow label="Work Location" value={displayOrDash(staff.workLocation)} />
                <EmploymentRow label="Employment Type" value={displayOrDash(staff.employmentType)} />
                <EmploymentRow
                  label="Rate"
                  value={
                    typeof staff.weekdayRate === "number"
                      ? `$${staff.weekdayRate.toFixed(2)} /hr`
                      : "—"
                  }
                />
                <EmploymentRow
                  label="Reports To"
                  value={staff.reportsTo ? `${staff.reportsTo} ›` : "—"}
                  last
                />
                <button type="button" className={styles.editEmploymentBtn} onClick={startEmploymentEdit}>
                  <EditIcon />
                  Edit Employment Details
                </button>
              </>
            )}
          </section>

          <section className={styles.reactivationAlert}>
            <span className={styles.reactivationAlertIcon} aria-hidden="true"><RefreshIcon /></span>
            <div>
              <p className={styles.reactivationAlertTitle}>
                This employee was reactivated. Previously terminated on {prevTerminatedDisplay}.
              </p>
              <p className={styles.reactivationAlertSub}>
                Rehire Date <span className={styles.reactivationAlertDate}>{fmtDateWithDay(staff.rehireDate)}</span>
              </p>
            </div>
            <span className={styles.activePill}>Active</span>
          </section>

          {prevTerm && (
            <>
              <p className={styles.sectionLabel}>TERMINATION SUMMARY (PREVIOUS)</p>
              <section className={styles.terminationPrevCard}>
                <EmploymentRow label="Last Working Day" value={fmtDateWithDay(prevTerm.lastWorkingDate)} />
                <EmploymentRow label="Reason for Leaving" value={prevTerm.terminationReason || "—"} />
                <EmploymentRow label="Terminated By" value={prevTerm.terminatedByName || "—"} />
                <button
                  type="button"
                  className={styles.terminationPrevToggle}
                  onClick={() => setTermDetailsOpen((v) => !v)}
                >
                  View Termination Details
                  <svg
                    width="14"
                    height="14"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2.5"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    className={`${styles.toggleArrow} ${termDetailsOpen ? styles.toggleArrowOpen : ""}`}
                    aria-hidden="true"
                  >
                    <polyline points="6 9 12 15 18 9" />
                  </svg>
                </button>
                {termDetailsOpen && (
                  <>
                    <EmploymentRow label="Notice Given Date" value={fmtDateWithDay(prevTerm.noticeGivenDate)} />
                    <EmploymentRow label="Termination Date" value={prevTerminatedDisplay} accent last />
                  </>
                )}
              </section>
            </>
          )}
        </>
      ) : (
        <>
      {/* Profile card — orange notice-mode variant when the employee has
          an active notice_given row. */}
      <section className={`${styles.profileCard} ${hasNotice ? styles.profileCardNotice : ""}`}>
        <div className={styles.profileTop}>
          <div className={styles.avatarWrap} aria-hidden="true">
            <div className={styles.avatar}>{initialsOf(staff.name)}</div>
            <span className={`${styles.avatarDot} ${hasNotice ? styles.avatarDotNotice : ""}`} />
          </div>
          <div className={styles.profileMain}>
            <h2 className={styles.profileName}>{staff.name}</h2>
            <p className={styles.profilePos}>{staff.positionLabel}</p>
            {hasNotice ? (
              readyToTerminate ? (
                <span className={styles.readyPill}>Ready to Terminate</span>
              ) : (
                <span className={styles.noticePill}>Notice Given</span>
              )
            ) : (
              <span className={styles.activePill}>Active</span>
            )}
          </div>
          {hasNotice && noticeDaysRemaining !== null && noticeDaysRemaining >= 0 && (
            <div className={styles.noticeCountdown} aria-label="Days remaining">
              <span className={styles.noticeCountdownIcon} aria-hidden="true"><ClockIcon /></span>
              <div className={styles.noticeCountdownText}>
                <p className={styles.noticeCountdownDays}>{noticeDaysRemaining} days</p>
                <p className={styles.noticeCountdownSub}>remaining</p>
              </div>
            </div>
          )}
        </div>

        {hasNotice && notice && (
          <>
            <div className={styles.profileDivider} aria-hidden="true" />
            <div className={styles.noticeDateGrid}>
              <div className={styles.noticeDateCol}>
                <span className={styles.noticeDateIcon} aria-hidden="true"><CalendarMiniIcon /></span>
                <div>
                  <p className={styles.noticeDateLabel}>LAST WORKING DAY</p>
                  <p className={styles.noticeDateValue}>{fmtDateWithDay(notice.lastWorkingDay)}</p>
                </div>
              </div>
              <div className={styles.noticeDateDivider} aria-hidden="true" />
              <div className={styles.noticeDateCol}>
                <div>
                  <p className={styles.noticeDateLabel}>NOTICE GIVEN DATE</p>
                  <p className={styles.noticeDateValueMuted}>{fmtDateWithDay(notice.noticeGivenDate)}</p>
                </div>
              </div>
            </div>
          </>
        )}

        <div className={styles.profileDivider} aria-hidden="true" />
        <div className={styles.profileStats}>
          <StatCell label="Start Date" value={fmtDate(staff.startDate)} />
          <StatCell label="Visa Type" value={staff.visaType} />
          <StatCell
            label="Visa Expiry"
            value={visaWarn ? `${visaDays} days` : fmtDate(staff.visaExpiry)}
            valueSub={visaWarn ? fmtDate(staff.visaExpiry) : undefined}
            accent={visaWarn}
            warn={visaWarn}
          />
        </div>
      </section>

      {rateCard}

      {/* Phone row */}
      {staff.phone && (
        <button
          type="button"
          className={styles.linkRow}
          onClick={() => window.open(`tel:${staff.phone.replace(/\s/g, "")}`, "_self")}
        >
          <span className={styles.linkRowIcon} aria-hidden="true"><PhoneIcon /></span>
          <span className={styles.linkRowLabel}>Phone</span>
          <span className={styles.linkRowValue}>{staff.phone}</span>
          <span className={styles.chev} aria-hidden="true">›</span>
        </button>
      )}

      {/* Notice information — only when the employee is under notice. */}
      {hasNotice && notice && (
        <>
          <p className={styles.sectionLabel}>NOTICE INFORMATION</p>
          <section className={styles.noticeInfoCard}>
            <EditableDateRow
              label="Notice Given Date"
              value={notice.noticeGivenDate}
              onSave={handleSaveNoticeGivenDate}
            />
            <InfoRow label="Last Working Day" value={fmtDateWithDay(notice.lastWorkingDay)} accent />
            <InfoRow label="Reason for Leaving" value={reasonDisplay} />
            <InfoRow label="Rehire Eligible" value={notice.rehireEligible || "—"} />
            <InfoRow label="Manager Notes" value={notice.managerNotes || "—"} last />
          </section>
        </>
      )}
        </>
      )}

      {/* Onboarding documents — the five sections of the employee's own
          onboarding form, each either waiting on them or ready to review.
          "Active Employees" includes people still part-way through, so the
          per-section state is the point of this card rather than decoration.

          Read-only on purpose. Sending a section back belongs to the Employee
          Review page, which is reached from New Employees and only exists
          while an onboarding is unsigned-off; anyone being read here is
          already active, so a Reject button would offer to reopen a decision
          that has been made. The View sheets stay — this is where the
          documents live once the review is over. */}
      <p className={styles.sectionLabel}>ONBOARDING DOCUMENTS</p>
      <section className={styles.docsCard}>
        {ONBOARDING_SECTIONS.map((section, i) => {
          const submitted = isSectionSubmitted(section, staff);
          return (
            <DocRow
              key={section.key}
              // The picture the employee met this step under, rather than a
              // filing-cabinet icon repeated five times: the rows are read by
              // someone checking off sections, and five identical icons make
              // the list something to read word by word instead of scan.
              icon={ONBOARDING_STEP_ICONS[section.step]}
              label={section.label}
              submitted={submitted}
              onClick={submitted ? () => setOpenDoc(section.key) : undefined}
              last={i === ONBOARDING_SECTIONS.length - 1}
            />
          );
        })}
      </section>

      {/* HR notes are not an onboarding document, so they sit outside that
          card rather than under a heading that would misdescribe them. Kept
          because this is the one place the notes come pre-filtered to the
          employee whose page you are already on. */}
      <p className={styles.sectionLabel}>HR RECORDS</p>
      <section className={styles.docsCard}>
        <DocRow
          icon={<DocIcon />}
          label="HR Notes"
          submitted
          onClick={() =>
            router.push(`/people/hr-notes?search=${encodeURIComponent(staff.name)}`)
          }
          last
        />
      </section>

      {/* Change status */}
      <p className={styles.sectionLabel}>CHANGE STATUS</p>
      {staff.isReactivated ? (
        <div className={styles.statusGridSingle}>
          <button
            type="button"
            className={styles.statusCard}
            onClick={() => setTerminateOpen(true)}
          >
            <StopIcon />
            <span className={styles.statusLabel}>{terminateShort}</span>
          </button>
        </div>
      ) : terminateRequest?.status === "pending" ? (
        <section className={styles.termAsk}>
          <p className={styles.termAskTitle}>Termination requested</p>
          <p className={styles.termAskText}>
            {terminateRequest.requestedByName || "Someone"} asked for {staff.name} to be
            terminated
            {terminateRequest.lastWorkingDay
              ? `, last working day ${fmtDateWithDay(terminateRequest.lastWorkingDay)}`
              : ""}
            .{terminateRequest.reason ? ` Reason: ${terminateRequest.reason}` : ""}
          </p>
          {canTerminate ? (
            <div className={styles.termAskRow}>
              <button
                type="button"
                className={styles.termAskKeep}
                disabled={terminating}
                onClick={() => void handleKeepAfterRequest()}
              >
                Keep employee
              </button>
              <button
                type="button"
                className={styles.termAskGo}
                disabled={terminating}
                onClick={() => void handleApproveTerminateRequest()}
              >
                {terminating ? "Working…" : "Terminate"}
              </button>
            </div>
          ) : (
            <p className={styles.termAskText}>Waiting on an owner.</p>
          )}
        </section>
      ) : (
      <div className={hasNotice ? styles.statusGrid : styles.statusGridSingle}>
        {hasNotice ? (
          <>
            <button
              type="button"
              className={styles.statusCard}
              onClick={handleCancelNotice}
              disabled={cancellingNotice}
            >
              <EditIcon />
              <span className={styles.statusLabel}>
                {cancellingNotice ? "Cancelling…" : "Cancel Notice"}
              </span>
            </button>
            <button
              type="button"
              className={styles.statusCard}
              onClick={() => setTerminateOpen(true)}
            >
              <StopIcon />
              <span className={styles.statusLabel}>{terminateLabel}</span>
            </button>
          </>
        ) : (
          <button
            type="button"
            className={styles.statusCard}
            onClick={() => setTerminateOpen(true)}
          >
            <StopIcon />
            <span className={styles.statusLabel}>{terminateShort}</span>
          </button>
        )}
      </div>
      )}

      {/* `staff` is accepted as an OnboardingSubmission because it carries the
          same field names — the two were written from one shape on purpose, so
          the owner's review sheet and this page read the same document. */}
      {openDoc && (
        <OnboardingSectionModal
          sectionKey={openDoc}
          submission={staff}
          onClose={() => setOpenDoc(null)}
        />
      )}

      {terminateOpen && (
        <TerminateModal
          staff={staff}
          defaultDate={notice?.lastWorkingDay || ""}
          defaultReason={notice?.reasonForLeaving ?? ""}
          defaultReasonOther={notice?.reasonForLeavingOther ?? ""}
          submitting={terminating}
          onClose={() => (terminating ? undefined : setTerminateOpen(false))}
          onConfirm={handleConfirmTermination}
        />
      )}

      {calRehireOpen && (
        <CalendarPicker
          value={editRehireDate}
          maxDate="2030-12-31"
          singleOnly
          onChange={setEditRehireDate}
          onRangeChange={() => {}}
          onClose={() => setCalRehireOpen(false)}
        />
      )}
    </div>
  );
}

/* ── Subcomponents ── */

function TopBar({
  onBack,
  menuOpen,
  onToggleMenu,
  onDelete,
  deleting,
}: {
  onBack: () => void;
  menuOpen?: boolean;
  onToggleMenu?: () => void;
  onDelete?: () => void;
  deleting?: boolean;
}) {
  const hasMenu = Boolean(onToggleMenu && onDelete);
  return (
    <div className={styles.topBar}>
      <button type="button" className={styles.iconBtn} onClick={onBack} aria-label="Back">
        <ChevronLeft />
      </button>
      <h1 className={styles.topTitle}>Employee Details</h1>
      <div className={styles.topMoreWrap}>
        <button
          type="button"
          className={styles.iconBtn}
          aria-label="More"
          aria-haspopup={hasMenu ? "menu" : undefined}
          aria-expanded={hasMenu ? menuOpen : undefined}
          onClick={hasMenu ? onToggleMenu : undefined}
        >
          <DotsIcon />
        </button>
        {hasMenu && menuOpen && (
          <>
            <button
              type="button"
              className={styles.topMenuBackdrop}
              aria-label="Close menu"
              onClick={onToggleMenu}
            />
            <div className={styles.topMenu} role="menu">
              <button
                type="button"
                role="menuitem"
                className={styles.topMenuItemDanger}
                onClick={onDelete}
                disabled={deleting}
              >
                {deleting ? "Deleting…" : "Delete employee"}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

function StatCell({
  label,
  value,
  valueSub,
  accent = false,
  warn = false,
}: {
  label: string;
  value: string;
  valueSub?: string;
  accent?: boolean;
  warn?: boolean;
}) {
  return (
    <div className={styles.statCell}>
      <p className={styles.statLabel}>{label}</p>
      <p className={`${styles.statValue} ${accent ? styles.statValueAccent : ""}`}>
        {value}
        {warn && <span className={styles.warnDot} aria-hidden="true">!</span>}
      </p>
      {valueSub && <p className={styles.statValueSub}>{valueSub}</p>}
    </div>
  );
}

/**
 * One row of the onboarding card.
 *
 * A submitted section opens; one that hasn't arrived yet gets the word Pending
 * and nothing to press. There is no document to open, and a live-looking row
 * that opened an empty sheet would only invite the tap.
 */
function DocRow({
  icon,
  label,
  submitted,
  onClick,
  last = false,
}: {
  icon: React.ReactNode;
  label: string;
  submitted: boolean;
  onClick?: () => void;
  last?: boolean;
}) {
  const interactive = submitted && Boolean(onClick);
  return (
    <div
      role={interactive ? "button" : undefined}
      tabIndex={interactive ? 0 : undefined}
      onClick={interactive ? onClick : undefined}
      onKeyDown={
        interactive
          ? (e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                onClick?.();
              }
            }
          : undefined
      }
      className={`${styles.docRow} ${last ? styles.docRowLast : ""} ${
        submitted ? "" : styles.docRowPending
      }`}
    >
      <span className={styles.docRowIcon} aria-hidden="true">{icon}</span>
      <span className={styles.docRowLabel}>{label}</span>
      <span className={styles.docRowActions}>
        {submitted ? (
          <span className={styles.docRowView}>View</span>
        ) : (
          <span className={styles.docRowPendingLabel}>Pending</span>
        )}
      </span>
    </div>
  );
}

function EmploymentRow({
  label,
  value,
  accent = false,
  last = false,
}: {
  label: string;
  value: string;
  accent?: boolean;
  last?: boolean;
}) {
  return (
    <div className={`${styles.employmentRow} ${last ? styles.employmentRowLast : ""}`}>
      <span className={styles.employmentLabel}>{label}</span>
      <span className={`${styles.employmentValue} ${accent ? styles.employmentValueAccent : ""}`}>
        {value}
      </span>
    </div>
  );
}

function EmploymentEditRow({
  label,
  children,
  last = false,
}: {
  label: string;
  children: React.ReactNode;
  last?: boolean;
}) {
  return (
    <div className={`${styles.employmentEditRow} ${last ? styles.employmentRowLast : ""}`}>
      <span className={styles.employmentLabel}>{label}</span>
      <div className={styles.employmentEditControl}>{children}</div>
    </div>
  );
}

function RefreshIcon() {
  return (
    <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <polyline points="23 4 23 10 17 10" />
      <path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10" />
    </svg>
  );
}

function InfoRow({
  label,
  value,
  accent = false,
  last = false,
}: {
  label: string;
  value: string;
  accent?: boolean;
  last?: boolean;
}) {
  return (
    <div className={`${styles.infoRow} ${last ? styles.infoRowLast : ""}`}>
      <span className={styles.infoLabel}>{label}</span>
      <span className={`${styles.infoValue} ${accent ? styles.infoValueAccent : ""}`}>{value}</span>
    </div>
  );
}

function TerminateModal({
  staff,
  defaultDate,
  defaultReason,
  defaultReasonOther,
  submitting,
  onClose,
  onConfirm,
}: {
  staff: Staff;
  defaultDate: string;
  defaultReason: string;
  defaultReasonOther: string;
  submitting: boolean;
  onClose: () => void;
  onConfirm: (lastDayISO: string, reason: string, reasonOther: string) => void;
}) {
  const [reason, setReason] = useState(defaultReason);
  const [reasonOther, setReasonOther] = useState(defaultReasonOther);
  const [lastDayISO, setLastDayISO] = useState<string>(() => {
    if (defaultDate) return defaultDate;
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  });

  return (
    <div
      className={styles.sheetBackdrop}
      role="dialog"
      aria-modal="true"
      aria-label="Terminate employee"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className={styles.sheet}>
        <div className={styles.sheetGrabber} aria-hidden="true" />
        <div className={styles.sheetHeader}>
          <div className={styles.sheetIcon} aria-hidden="true">
            <AlertOctagonIcon />
          </div>
          <div className={styles.sheetHeaderText}>
            <h3 className={styles.sheetTitle}>Terminate Employee?</h3>
            <p className={styles.sheetDesc}>
              Please confirm the last working date.
              <br />
              This employee will be moved from Active Employees to Terminated Employees.
            </p>
          </div>
          <button
            type="button"
            className={styles.iconBtn}
            onClick={onClose}
            aria-label="Close"
            disabled={submitting}
          >
            <CloseIcon />
          </button>
        </div>

        <section className={styles.sheetCard}>
          <p className={styles.sheetFieldLabel}>EMPLOYEE</p>
          <p className={styles.sheetEmployeeName}>{staff.name}</p>
          <p className={styles.sheetEmployeePos}>{staff.positionLabel}</p>

          <div className={styles.sheetDivider} aria-hidden="true" />

          <p className={styles.sheetFieldLabel}>LAST WORKING DATE</p>
          <div className={styles.sheetDateRow}>
            <span className={styles.sheetDateIcon} aria-hidden="true"><CalendarMiniIcon /></span>
            <span className={styles.sheetDateValue}>
              {fmtDateWithDay(lastDayISO)}
            </span>
            <span className={styles.sheetEditBtn} aria-hidden="true">Edit</span>
            {/* The real input lies invisibly over the whole row, so a tap lands
                on it directly. iPhones do not reliably open the date wheel when
                a button asks for it through showPicker(). */}
            <input
              type="date"
              className={styles.sheetDateInput}
              value={lastDayISO}
              onChange={(e) => { if (e.target.value) setLastDayISO(e.target.value); }}
              disabled={submitting}
              aria-label="Last working date"
            />
          </div>
          <p className={styles.sheetHint}>This should be the employee&apos;s final day of work.</p>

          <div className={styles.sheetDivider} aria-hidden="true" />

          <p className={styles.sheetFieldLabel}>REASON FOR LEAVING</p>
          <select
            className={styles.sheetSelect}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            disabled={submitting}
          >
            <option value="">Select a reason</option>
            {LEAVING_REASONS.map((r) => (
              <option key={r} value={r}>{r}</option>
            ))}
          </select>
          {reason === "Other" && (
            <input
              className={styles.sheetInput}
              value={reasonOther}
              maxLength={120}
              placeholder="What was the reason?"
              onChange={(e) => setReasonOther(e.target.value)}
              disabled={submitting}
            />
          )}
        </section>

        <div className={styles.sheetInfoBox}>
          <span className={styles.sheetInfoIcon} aria-hidden="true"><InfoCircleIcon /></span>
          <p className={styles.sheetInfoText}>
            After termination, the employee will be removed from active schedules and payroll.
            All records and documents will be archived for reference.
          </p>
        </div>

        <div className={styles.sheetActions}>
          <button
            type="button"
            className={styles.sheetCancelBtn}
            onClick={onClose}
            disabled={submitting}
          >
            Cancel
          </button>
          <button
            type="button"
            className={styles.sheetConfirmBtn}
            onClick={() => onConfirm(lastDayISO, reason, reasonOther)}
            disabled={submitting || !lastDayISO}
          >
            {submitting ? "Terminating…" : "Confirm Termination"}
          </button>
        </div>
      </div>
    </div>
  );
}

/* ── Icons ── */

function ChevronLeft() {
  return (
    <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <polyline points="15 18 9 12 15 6" />
    </svg>
  );
}

function DotsIcon() {
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <circle cx="5" cy="12" r="2" />
      <circle cx="12" cy="12" r="2" />
      <circle cx="19" cy="12" r="2" />
    </svg>
  );
}

function PhoneIcon() {
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7A2 2 0 0 1 22 16.92z" />
    </svg>
  );
}

function DocIcon() {
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
      <polyline points="14 2 14 8 20 8" />
      <line x1="16" y1="13" x2="8" y2="13" />
      <line x1="16" y1="17" x2="8" y2="17" />
    </svg>
  );
}

function StopIcon() {
  return (
    <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="12" cy="12" r="10" />
      <line x1="4.93" y1="4.93" x2="19.07" y2="19.07" />
    </svg>
  );
}

function AlertOctagonIcon() {
  return (
    <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="12" cy="12" r="10" />
      <line x1="12" y1="8" x2="12" y2="12" />
      <line x1="12" y1="16" x2="12.01" y2="16" />
    </svg>
  );
}

function InfoCircleIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="12" cy="12" r="10" />
      <line x1="12" y1="16" x2="12" y2="12" />
      <line x1="12" y1="8" x2="12.01" y2="8" />
    </svg>
  );
}

function ClockIcon() {
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="12" cy="12" r="10" />
      <polyline points="12 6 12 12 16 14" />
    </svg>
  );
}

function CalendarMiniIcon() {
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="3" y="4" width="18" height="18" rx="2" />
      <line x1="16" y1="2" x2="16" y2="6" />
      <line x1="8" y1="2" x2="8" y2="6" />
      <line x1="3" y1="10" x2="21" y2="10" />
    </svg>
  );
}

function EditIcon() {
  return (
    <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7" />
      <path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z" />
    </svg>
  );
}

function CloseIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <line x1="18" y1="6" x2="6" y2="18" />
      <line x1="6" y1="6" x2="18" y2="18" />
    </svg>
  );
}
