"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import {
  addDoc,
  collection,
  doc,
  getDoc,
  getDocs,
  serverTimestamp,
  updateDoc,
} from "firebase/firestore";
import { getDownloadURL, ref as storageRef, uploadBytes } from "firebase/storage";
import { getDb } from "@/lib/firebase";
import { getStorage } from "@/lib/firebase-storage";
import { useAuth } from "@/components/AuthProvider";
import { CHEF_USERNAMES, OWNER_USERNAMES } from "@/lib/permissions";
import {
  isActiveEmployee,
  isPastOnboarding,
  isTeamMember,
  staffOnboardingFlags,
} from "@/lib/staff-active";
import { emailToUsername } from "@/lib/username";
import Splash from "@/components/Splash";
import styles from "./IncidentReportForm.module.css";

/* ──────────────────────────────────────────────────────────────────────
 * Incident Report — the HR note for a workplace injury, accident or near
 * miss, laid out as one card per question.
 *
 * Saved into `hr_notes` like every other note, so the HR Notes list and the
 * note page read it unchanged: `fields` holds each answer under its heading,
 * in the order the page prints them, and each photo as "Photo N" (which the
 * note page draws as an image). The same answers are also kept together in
 * `incident`, so the form can be reopened for editing exactly as it was filled.
 * Photos go to Firebase Storage the moment they are picked.
 * ──────────────────────────────────────────────────────────────────── */

const INCIDENT_TYPES = ["Injury / Illness", "Accident / Damage", "Near Miss"] as const;
type IncidentType = (typeof INCIDENT_TYPES)[number];
const INJURY: IncidentType = "Injury / Illness";

const INJURY_TYPES = [
  "Cut / Laceration",
  "Burn / Scald",
  "Puncture Wound",
  "Bruise / Swelling",
  "Sprain / Strain",
  "Fracture",
  "Eye Injury",
  "Allergic Reaction",
  "Illness",
  "Other / Unknown",
] as const;

const ACTIONS = ["First aid given", "Medical treatment (e.g. GP / Hospital)", "Other"] as const;

const WORK_CAPACITY = ["Normal Duties", "Modified Duties (Temporary)", "Unable to Work"] as const;

const MAX = { location: 150, witness: 100, details: 500, bodyPart: 80, actionNote: 300, preventive: 300 };

/** Owners first, then the head chef; chinglam is Chuck's second login, not a second person. */
const REPORTER_USERNAMES = [...OWNER_USERNAMES, ...[...CHEF_USERNAMES].filter((u) => u !== "chinglam")];

type Person = {
  id: string;
  name: string;
  sub: string;
  /** For someone who has left: their last working day, YYYY-MM-DD. */
  lastDay?: string;
  /** A muted line shown beside the name even when `sub` is hidden. */
  note?: string;
};

type IncidentData = {
  reportedBy: string;
  reportedByName: string;
  reportedByRole: string;
  type: IncidentType | "";
  time: string;
  location: string;
  witness: string;
  details: string;
  bodyPart: string;
  injuryType: string;
  actions: string[];
  actionNote: string;
  workCapacity: string;
  preventiveAction: string;
  photos: string[];
};

type StaffRow = Record<string, unknown> & { username?: string; role?: string };

function str(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
}

function cap(s: string): string {
  return s ? s.charAt(0).toUpperCase() + s.slice(1) : s;
}

/** "Christine (Yu-Ting Chen)" when a preferred name differs from the legal one. */
function employeeLabel(raw: StaffRow): string {
  const legal = str(raw.fullName) || [str(raw.firstName), str(raw.lastName)].filter(Boolean).join(" ");
  const preferred = str(raw.preferredName);
  if (preferred && legal && preferred.toLowerCase() !== str(raw.firstName).toLowerCase()) {
    return `${preferred} (${legal})`;
  }
  return legal || cap(str(raw.username)) || "Unknown";
}

function todayISO(): string {
  return new Date().toLocaleDateString("en-CA", { timeZone: "Australia/Sydney" });
}

function nowHHMM(): string {
  return new Date().toLocaleTimeString("en-GB", {
    timeZone: "Australia/Sydney",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
}

/** "13:14" → "1:14 PM". */
function fmtTime(hhmm: string): string {
  const [h, m] = hhmm.split(":").map(Number);
  if (Number.isNaN(h) || Number.isNaN(m)) return hhmm;
  return `${((h + 11) % 12) + 1}:${String(m).padStart(2, "0")} ${h >= 12 ? "PM" : "AM"}`;
}

/** "1:14 PM" or "13:14" → "13:14" (for reading an older note back). */
function toHHMM(label: string): string {
  const ampm = /^(\d{1,2}):(\d{2})\s*([AaPp])/.exec(label.trim());
  if (ampm) {
    const h = (parseInt(ampm[1], 10) % 12) + (ampm[3].toLowerCase() === "p" ? 12 : 0);
    return `${String(h).padStart(2, "0")}:${ampm[2]}`;
  }
  return /^\d{2}:\d{2}$/.test(label.trim()) ? label.trim() : "";
}

function fmtDate(iso: string): string {
  if (!iso) return "";
  const [y, m, d] = iso.split("-").map(Number);
  return new Date(y, m - 1, d).toLocaleDateString("en-AU", { day: "numeric", month: "short", year: "numeric" });
}

/** Long side 1600px, JPEG ~0.85: keeps phone photos small without losing detail. */
async function compressImageFile(file: File): Promise<Blob> {
  const MAX_DIM = 1600;
  const dataUrl: string = await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => (typeof reader.result === "string" ? resolve(reader.result) : reject(new Error("Could not read file.")));
    reader.onerror = () => reject(reader.error ?? new Error("Read failed."));
    reader.readAsDataURL(file);
  });
  const img: HTMLImageElement = await new Promise((resolve, reject) => {
    const i = new Image();
    i.onload = () => resolve(i);
    i.onerror = () => reject(new Error("Could not load image."));
    i.src = dataUrl;
  });
  const ratio = Math.min(1, MAX_DIM / Math.max(img.width, img.height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(img.width * ratio));
  canvas.height = Math.max(1, Math.round(img.height * ratio));
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Canvas not supported.");
  ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
  return await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("Could not encode image."))), "image/jpeg", 0.85);
  });
}

async function uploadPhoto(file: File, folder: string): Promise<string> {
  const blob = await compressImageFile(file);
  const rand = Math.random().toString(36).slice(2, 10);
  const ref = storageRef(getStorage(), `hr_notes/${folder}/${Date.now()}_${rand}.jpg`);
  await uploadBytes(ref, blob, { contentType: "image/jpeg" });
  return await getDownloadURL(ref);
}

/** The answers as the note page prints them: heading → text, in this order. */
function toFields(d: IncidentData): Record<string, string> {
  const title =
    d.type === INJURY
      ? `${d.type} – ${d.injuryType}${d.bodyPart ? ` (${d.bodyPart})` : ""}`
      : `${d.type} – ${d.location}`;
  const fields: Record<string, string> = {
    Title: title.slice(0, 100),
    "Reported By": `${d.reportedByName} (${d.reportedByRole})`,
    "Incident Type": d.type,
    Time: fmtTime(d.time),
    Location: d.location,
  };
  if (d.witness) fields.Witness = d.witness;
  fields.Details = d.details;
  if (d.type === INJURY) {
    fields["Body Part Affected"] = d.bodyPart;
    fields["Type of Injury"] = d.injuryType;
  }
  fields["Action Taken"] = [d.actions.join(", "), d.actionNote].filter(Boolean).join("\n");
  fields["Work Capacity"] = d.workCapacity;
  if (d.preventiveAction) fields["Preventive Action"] = d.preventiveAction;
  d.photos.forEach((url, i) => {
    fields[`Photo ${i + 1}`] = url;
  });
  return fields;
}

export default function IncidentReportForm({
  employeeIdParam,
  editNoteId,
}: {
  employeeIdParam: string;
  editNoteId: string;
}) {
  const router = useRouter();
  const { user } = useAuth();
  const isEdit = !!editNoteId;

  const [loading, setLoading] = useState(true);
  const [reporters, setReporters] = useState<Person[]>([]);
  const [employees, setEmployees] = useState<Person[]>([]);
  const [employeeId, setEmployeeId] = useState(employeeIdParam);
  const [date, setDate] = useState(todayISO());
  const [data, setData] = useState<IncidentData>(() => ({
    reportedBy: "",
    reportedByName: "",
    reportedByRole: "",
    type: INJURY,
    time: nowHHMM(),
    location: "",
    witness: "",
    details: "",
    bodyPart: "",
    injuryType: "",
    actions: [],
    actionNote: "",
    workCapacity: "",
    preventiveAction: "",
    photos: [],
  }));
  const [uploading, setUploading] = useState(0);
  const [saving, setSaving] = useState(false);
  const [missing, setMissing] = useState<string[]>([]);

  const set = <K extends keyof IncidentData>(key: K, value: IncidentData[K]) =>
    setData((prev) => ({ ...prev, [key]: value }));

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const snap = await getDocs(collection(getDb(), "staff_onboarding"));
        const rows = snap.docs.map((d) => ({ id: d.id, raw: d.data() as StaffRow }));

        // Reported by: the owners and the head chef only.
        const byUsername = new Map(rows.map((r) => [str(r.raw.username).toLowerCase(), r]));
        const reporterList: Person[] = REPORTER_USERNAMES.map((u) => {
          const row = byUsername.get(u);
          const first = row ? str(row.raw.preferredName) || str(row.raw.firstName) : "";
          return {
            id: u,
            name: first || cap(u),
            sub: CHEF_USERNAMES.has(u) ? "Head Chef" : "Owner",
          };
        });

        // Employee involved: everyone on Active Employees, and anyone who has
        // left since — an incident on someone's last shift is reported after
        // they have been terminated, often the same day. Which of the leavers
        // are offered depends on the incident's date (see `employeeOptions`).
        const employeeList: Person[] = rows
          .filter(({ raw }) => {
            const flags = staffOnboardingFlags(raw);
            return isTeamMember(flags) && isActiveEmployee(flags) && isPastOnboarding(flags);
          })
          .map(({ id, raw }) => ({ id, name: employeeLabel(raw), sub: str(raw.position) }))
          .sort((a, b) => a.name.localeCompare(b.name));
        const leavers: Person[] = rows
          .filter(({ raw }) => {
            const flags = staffOnboardingFlags(raw);
            const username = str(raw.username).toLowerCase();
            return (
              str(raw.status).toLowerCase() === "terminated" &&
              !OWNER_USERNAMES.has(username) &&
              isPastOnboarding(flags) &&
              /^\d{4}-\d{2}-\d{2}$/.test(str(raw.lastWorkingDate))
            );
          })
          .map(({ id, raw }) => {
            const lastDay = str(raw.lastWorkingDate);
            return { id, name: employeeLabel(raw), sub: str(raw.position), lastDay, note: `Last day ${fmtDate(lastDay)}` };
          })
          .sort((a, b) => a.name.localeCompare(b.name));
        employeeList.push(...leavers);

        let next: Partial<IncidentData> = {};
        let nextEmployee = employeeIdParam;
        if (isEdit) {
          const noteSnap = await getDoc(doc(getDb(), "hr_notes", editNoteId));
          if (noteSnap.exists()) {
            const n = noteSnap.data() as {
              employeeUid?: string;
              date?: string;
              incident?: Partial<IncidentData>;
              fields?: Record<string, string>;
            };
            nextEmployee = n.employeeUid ?? nextEmployee;
            if (n.date && !cancelled) setDate(n.date);
            if (n.incident) {
              next = n.incident;
            } else {
              // A report written on the old form: carry over what it had.
              const f = n.fields ?? {};
              next = {
                time: toHHMM(f["Time (Approx.)"] ?? "") || undefined,
                witness: f.Witness ?? "",
                details: f.Details ?? "",
                actionNote: f["Action Taken"] ?? "",
                photos: f["Attach Photo"] ? [f["Attach Photo"]] : [],
              };
            }
          }
        }

        // An employee who has since left still reads back on their own report.
        if (nextEmployee && !employeeList.some((e) => e.id === nextEmployee)) {
          const row = rows.find((r) => r.id === nextEmployee);
          if (row) employeeList.unshift({ id: row.id, name: employeeLabel(row.raw), sub: str(row.raw.position) });
        }

        if (cancelled) return;
        setReporters(reporterList);
        setEmployees(employeeList);
        setEmployeeId(nextEmployee);
        const me = emailToUsername(user?.email ?? "").toLowerCase();
        const defaultReporter = reporterList.find((r) => r.id === me) ?? null;
        setData((prev) => {
          const merged = { ...prev, ...Object.fromEntries(Object.entries(next).filter(([, v]) => v !== undefined)) } as IncidentData;
          if (!merged.reportedBy && defaultReporter) {
            merged.reportedBy = defaultReporter.id;
            merged.reportedByName = defaultReporter.name;
            merged.reportedByRole = defaultReporter.sub;
          }
          return merged;
        });
      } catch (err) {
        console.error("[incident-report] load failed:", err);
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [employeeIdParam, editNoteId, isEdit, user?.email]);

  const employee = employees.find((e) => e.id === employeeId) ?? null;
  // Those who have left are offered only for an incident on or before their
  // last working day — they were still on the team then. Whoever is already
  // chosen stays, so an old report still reads back.
  const employeeOptions = useMemo(
    () => employees.filter((e) => !e.lastDay || e.lastDay >= date || e.id === employeeId),
    [employees, date, employeeId],
  );
  const isInjury = data.type === INJURY;

  function validate(): string[] {
    const out: string[] = [];
    if (!data.reportedBy) out.push("Reported by");
    if (!employee) out.push("Employee Involved");
    if (!data.type) out.push("Incident Type");
    if (!date) out.push("Date");
    if (!data.time) out.push("Time");
    if (!data.location.trim()) out.push("Location");
    if (!data.details.trim()) out.push("Details");
    if (isInjury && !data.bodyPart.trim()) out.push("Body Part Affected");
    if (isInjury && !data.injuryType) out.push("Type of Injury");
    if (data.actions.length === 0) out.push("Action Taken");
    if (!data.workCapacity) out.push("Work Capacity");
    if (data.photos.length === 0) out.push("Supporting Evidence (at least one photo)");
    return out;
  }

  async function handlePhotos(files: FileList | null) {
    if (!files || files.length === 0) return;
    const list = Array.from(files);
    setUploading((n) => n + list.length);
    for (const file of list) {
      try {
        const url = await uploadPhoto(file, employeeId || "incident");
        setData((prev) => ({ ...prev, photos: [...prev.photos, url] }));
      } catch (err) {
        alert(err instanceof Error ? err.message : "Could not upload the photo.");
      } finally {
        setUploading((n) => n - 1);
      }
    }
  }

  async function handleSave() {
    if (saving || !user) return;
    const problems = validate();
    setMissing(problems);
    if (problems.length > 0) return;
    if (uploading > 0) {
      alert("Photos are still uploading. Please wait a moment.");
      return;
    }
    setSaving(true);
    try {
      const incident: IncidentData = {
        ...data,
        location: data.location.trim(),
        witness: data.witness.trim(),
        details: data.details.trim(),
        bodyPart: isInjury ? data.bodyPart.trim() : "",
        injuryType: isInjury ? data.injuryType : "",
        actionNote: data.actionNote.trim(),
        preventiveAction: data.preventiveAction.trim(),
      };
      const fields = toFields(incident);
      const emp = employee!;
      const empName = emp.name.replace(/\s*\(.*\)$/, "");
      if (isEdit) {
        await updateDoc(doc(getDb(), "hr_notes", editNoteId), {
          employeeUid: emp.id,
          employeeName: empName,
          date,
          fields,
          checkboxes: [],
          incident,
        });
        router.push(`/people/hr-notes/${editNoteId}`);
      } else {
        const addedBy = emailToUsername(user.email ?? "");
        await addDoc(collection(getDb(), "hr_notes"), {
          category: "incident",
          kind: "Incident Report",
          employeeUid: emp.id,
          employeeName: empName,
          employeeRole: emp.sub || "Staff",
          date,
          fields,
          checkboxes: [],
          incident,
          addedByUid: user.uid,
          addedByName: cap(addedBy),
          createdAt: serverTimestamp(),
        });
        router.push("/people/hr-notes");
      }
    } catch (err) {
      alert(err instanceof Error ? err.message : "Failed to save.");
      setSaving(false);
    }
  }

  if (loading) return <Splash />;

  return (
    <div className={styles.page}>
      <button
        type="button"
        className={styles.backBtn}
        onClick={() => router.push(isEdit ? `/people/hr-notes/${editNoteId}` : "/people/hr-notes/add")}
        aria-label="Back"
      >
        <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
          <polyline points="15 18 9 12 15 6" />
        </svg>
      </button>

      <header className={styles.heading}>
        <span className={styles.heroIcon} aria-hidden="true">
          <svg width="30" height="30" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M12 2L4 6v6c0 5 3.5 9.5 8 10 4.5-.5 8-5 8-10V6l-8-4z" />
            <line x1="12" y1="8" x2="12" y2="13" />
            <line x1="12" y1="16" x2="12.01" y2="16" />
          </svg>
        </span>
        <div>
          <h1 className={styles.title}>Incident Report</h1>
          <p className={styles.subtitle}>Report a workplace injury, accident or near miss.</p>
        </div>
      </header>

      {/* Reported by */}
      <section className={styles.rowCard}>
        <p className={styles.rowLabel}>
          <PersonIcon />
          Reported by <span className={styles.req}>*</span>
        </p>
        <Dropdown
          value={data.reportedBy}
          options={reporters}
          placeholder="Select"
          withAvatar
          onChange={(p) =>
            setData((prev) => ({ ...prev, reportedBy: p.id, reportedByName: p.name, reportedByRole: p.sub }))
          }
        />
      </section>

      {/* Employee involved */}
      <section className={styles.rowCard}>
        <p className={styles.rowLabel}>
          <PersonIcon />
          Employee Involved <span className={styles.req}>*</span>
        </p>
        <Dropdown
          value={employeeId}
          options={employeeOptions}
          placeholder="Select employee"
          withAvatar
          hideSub
          onChange={(p) => setEmployeeId(p.id)}
        />
      </section>

      {/* Incident type */}
      <section className={styles.card}>
        <p className={styles.cardLabel}>
          <LayersIcon />
          Incident Type <span className={styles.req}>*</span>
        </p>
        <div className={styles.chips}>
          {INCIDENT_TYPES.map((t) => (
            <button
              key={t}
              type="button"
              className={data.type === t ? styles.chipOn : styles.chip}
              onClick={() => set("type", t)}
            >
              {t}
            </button>
          ))}
        </div>
      </section>

      {/* Date | Time */}
      <div className={styles.twoCol}>
        <section className={styles.card}>
          <p className={styles.cardLabel}>
            <CalendarIcon />
            Date <span className={styles.req}>*</span>
          </p>
          <label className={styles.pickerBox}>
            <span>{fmtDate(date)}</span>
            <CalendarIcon />
            <input
              type="date"
              className={styles.hiddenPicker}
              value={date}
              max={todayISO()}
              onChange={(e) => setDate(e.target.value)}
            />
          </label>
        </section>
        <section className={styles.card}>
          <p className={styles.cardLabel}>
            <ClockIcon />
            Time <span className={styles.req}>*</span>
          </p>
          <label className={styles.pickerBox}>
            <span>{data.time ? fmtTime(data.time) : "Select"}</span>
            <ChevronDown />
            <input
              type="time"
              className={styles.hiddenPicker}
              value={data.time}
              onChange={(e) => set("time", e.target.value)}
            />
          </label>
        </section>
      </div>

      {/* Location */}
      <section className={styles.card}>
        <p className={styles.cardLabel}>
          <PinIcon />
          Location <span className={styles.req}>*</span>
        </p>
        <p className={styles.hint}>Where exactly did it happen? Be specific (e.g. Outdoor – Between Garden T12 and T13).</p>
        <TextBox
          value={data.location}
          max={MAX.location}
          placeholder="e.g. Outdoor – Between Garden T12 and T13, Kitchen – Prep Area"
          onChange={(v) => set("location", v)}
        />
      </section>

      {/* Witness */}
      <section className={styles.card}>
        <p className={styles.cardLabel}>
          <PeopleIcon />
          Witness <span className={styles.optional}>(Optional)</span>
        </p>
        <TextBox value={data.witness} max={MAX.witness} placeholder="e.g. Staff name(s)" onChange={(v) => set("witness", v)} />
      </section>

      {/* Details */}
      <section className={styles.card}>
        <p className={styles.cardLabel}>
          <DocIcon />
          Details <span className={styles.req}>*</span>
        </p>
        <p className={styles.hint}>What happened? Include how the injury occurred.</p>
        <TextBox
          value={data.details}
          max={MAX.details}
          placeholder="e.g. A glass broke while clearing the table and I cut my foot."
          multiline
          onChange={(v) => set("details", v)}
        />
      </section>

      {/* Injury / illness details — only for an injury or illness */}
      {isInjury && (
        <section className={styles.card}>
          <p className={styles.cardLabel}>
            <BandageIcon />
            Injury / Illness Details <span className={styles.req}>*</span>
          </p>
          <div className={styles.twoColInner}>
            <div>
              <p className={styles.subLabel}>
                Body Part Affected <span className={styles.req}>*</span>
              </p>
              <TextBox
                value={data.bodyPart}
                max={MAX.bodyPart}
                placeholder="e.g. Top of left foot"
                noCounter
                onChange={(v) => set("bodyPart", v)}
              />
            </div>
            <div>
              <p className={styles.subLabel}>
                Type of Injury <span className={styles.req}>*</span>
              </p>
              <Dropdown
                value={data.injuryType}
                options={INJURY_TYPES.map((t) => ({ id: t, name: t, sub: "" }))}
                placeholder="Select"
                panelTitle="Type of Injury"
                panelPrompt="Select injury type"
                onChange={(p) => set("injuryType", p.id)}
              />
            </div>
          </div>
        </section>
      )}

      {/* Action taken */}
      <section className={styles.card}>
        <p className={styles.cardLabel}>
          <FirstAidIcon />
          Action Taken <span className={styles.req}>*</span>
        </p>
        <div className={styles.checks}>
          {ACTIONS.map((a) => {
            const on = data.actions.includes(a);
            const [main, extra] = a.split(" (");
            return (
              <label key={a} className={styles.checkRow}>
                <input
                  type="checkbox"
                  className={styles.checkbox}
                  checked={on}
                  onChange={() =>
                    set("actions", on ? data.actions.filter((x) => x !== a) : [...data.actions, a])
                  }
                />
                <span className={styles.checkText}>
                  {main}
                  {extra && <span className={styles.checkExtra}>({extra}</span>}
                </span>
              </label>
            );
          })}
        </div>
        <TextBox
          value={data.actionNote}
          max={MAX.actionNote}
          placeholder="Note (e.g. treatment details, who attended, outcome)"
          multiline
          onChange={(v) => set("actionNote", v)}
        />
      </section>

      {/* Work capacity */}
      <section className={styles.card}>
        <p className={styles.cardLabel}>
          <BriefcaseIcon />
          Work Capacity <span className={styles.req}>*</span>
        </p>
        <div className={styles.chips}>
          {WORK_CAPACITY.map((w) => {
            const [main, extra] = w.split(" (");
            return (
              <button
                key={w}
                type="button"
                className={data.workCapacity === w ? styles.chipOn : styles.chip}
                onClick={() => set("workCapacity", w)}
              >
                {main}
                {extra && <span className={styles.chipExtra}>({extra}</span>}
              </button>
            );
          })}
        </div>
      </section>

      {/* Preventive action */}
      <section className={styles.card}>
        <p className={styles.cardLabel}>
          <ShieldIcon />
          Preventive Action
        </p>
        <p className={styles.hint}>What will be done to reduce the risk of it happening again?</p>
        <TextBox
          value={data.preventiveAction}
          max={MAX.preventive}
          multiline
          onChange={(v) => set("preventiveAction", v)}
        />
      </section>

      {/* Supporting evidence */}
      <section className={styles.evidenceCard}>
        <p className={styles.cardLabel}>
          <ImageIcon />
          Supporting Evidence <span className={styles.req}>*</span>
        </p>
        <p className={styles.hint}>Please attach as many photos as possible, including the incident scene and the injury.</p>
        {data.photos.length > 0 && (
          <ul className={styles.photos}>
            {data.photos.map((url) => (
              <li key={url} className={styles.photoItem}>
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src={url} alt="Attached evidence" className={styles.photoImg} />
                <button
                  type="button"
                  className={styles.photoRemove}
                  aria-label="Remove photo"
                  onClick={() => set("photos", data.photos.filter((p) => p !== url))}
                >
                  ×
                </button>
              </li>
            ))}
          </ul>
        )}
        <label className={styles.attachBtn}>
          <input
            type="file"
            accept="image/*"
            multiple
            className={styles.hiddenFile}
            onChange={(e) => {
              void handlePhotos(e.target.files);
              e.target.value = "";
            }}
          />
          <CameraIcon />
          {uploading > 0 ? `Uploading ${uploading}…` : "Attach Photo(s)"}
        </label>
      </section>

      {missing.length > 0 && (
        <div className={styles.missing} role="alert">
          <p className={styles.missingTitle}>Please complete:</p>
          <ul className={styles.missingList}>
            {missing.map((m) => (
              <li key={m}>{m}</li>
            ))}
          </ul>
        </div>
      )}

      <button type="button" className={styles.saveBtn} onClick={() => void handleSave()} disabled={saving}>
        {saving ? "Saving…" : "Save Report"}
      </button>
    </div>
  );
}

/* ── Pieces ── */

function TextBox({
  value,
  max,
  placeholder,
  multiline = false,
  noCounter = false,
  onChange,
}: {
  value: string;
  max: number;
  placeholder?: string;
  multiline?: boolean;
  noCounter?: boolean;
  onChange: (v: string) => void;
}) {
  return (
    <div className={styles.textBox}>
      {multiline ? (
        <textarea
          className={styles.textarea}
          value={value}
          placeholder={placeholder}
          maxLength={max}
          rows={3}
          onChange={(e) => onChange(e.target.value.slice(0, max))}
        />
      ) : (
        <input
          type="text"
          className={styles.input}
          value={value}
          placeholder={placeholder}
          maxLength={max}
          onChange={(e) => onChange(e.target.value.slice(0, max))}
        />
      )}
      {!noCounter && (
        <span className={styles.counter}>
          {value.length}/{max}
        </span>
      )}
    </div>
  );
}

/**
 * A picker that opens a list under itself — the phone's own select wheel
 * cannot show a person's role under their name, nor a heading over the list.
 */
function Dropdown({
  value,
  options,
  placeholder,
  withAvatar = false,
  hideSub = false,
  panelTitle,
  panelPrompt,
  onChange,
}: {
  value: string;
  options: Person[];
  placeholder: string;
  withAvatar?: boolean;
  hideSub?: boolean;
  panelTitle?: string;
  panelPrompt?: string;
  onChange: (p: Person) => void;
}) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const current = useMemo(() => options.find((o) => o.id === value) ?? null, [options, value]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent | TouchEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("touchstart", onDown);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("touchstart", onDown);
    };
  }, [open]);

  return (
    <div className={styles.dropWrap} ref={wrapRef}>
      <button
        type="button"
        className={styles.dropBtn}
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        {withAvatar && <PersonIcon />}
        <span className={styles.dropText}>
          <span className={current ? styles.dropName : styles.dropPlaceholder}>{current?.name ?? placeholder}</span>
          {current && !hideSub && current.sub && <span className={styles.dropSub}>{current.sub}</span>}
        </span>
        <span className={open ? styles.chevOpen : styles.chev}>
          <ChevronDown />
        </span>
      </button>
      {open && (
        <div className={styles.panel} role="listbox">
          {panelTitle && (
            <div className={styles.panelHead}>
              <p className={styles.panelTitle}>{panelTitle}</p>
              <p className={styles.panelPrompt}>{panelPrompt}</p>
            </div>
          )}
          <ul className={styles.panelList}>
            {options.map((o) => (
              <li key={o.id}>
                <button
                  type="button"
                  role="option"
                  aria-selected={o.id === value}
                  className={o.id === value ? styles.optionOn : styles.option}
                  onClick={() => {
                    onChange(o);
                    setOpen(false);
                  }}
                >
                  <span>{o.name}</span>
                  {!hideSub && o.sub && <span className={styles.optionSub}>{o.sub}</span>}
                  {o.note && <span className={styles.optionSub}>{o.note}</span>}
                </button>
              </li>
            ))}
            {options.length === 0 && <li className={styles.optionEmpty}>Nobody to choose yet.</li>}
          </ul>
        </div>
      )}
    </div>
  );
}

/* ── Icons ── */

function Svg({ children }: { children: React.ReactNode }) {
  return (
    <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {children}
    </svg>
  );
}

function PersonIcon() {
  return (
    <Svg>
      <circle cx="12" cy="8" r="4" />
      <path d="M4 21c1-4 4.2-6 8-6s7 2 8 6" />
    </Svg>
  );
}

function LayersIcon() {
  return (
    <Svg>
      <path d="M12 3 2.5 8 12 13l9.5-5Z" />
      <path d="m2.5 12.5 9.5 5 9.5-5" />
      <path d="m2.5 16.5 9.5 5 9.5-5" />
    </Svg>
  );
}

function CalendarIcon() {
  return (
    <Svg>
      <rect x="3" y="4.5" width="18" height="16.5" rx="2" />
      <line x1="16" y1="2.5" x2="16" y2="6.5" />
      <line x1="8" y1="2.5" x2="8" y2="6.5" />
      <line x1="3" y1="10" x2="21" y2="10" />
    </Svg>
  );
}

function ClockIcon() {
  return (
    <Svg>
      <circle cx="12" cy="12" r="9" />
      <polyline points="12 7 12 12 15 14" />
    </Svg>
  );
}

function PinIcon() {
  return (
    <Svg>
      <path d="M12 21s-7-6.2-7-11.5a7 7 0 0 1 14 0C19 14.8 12 21 12 21Z" />
      <circle cx="12" cy="9.5" r="2.5" />
    </Svg>
  );
}

function PeopleIcon() {
  return (
    <Svg>
      <circle cx="9" cy="8" r="3.2" />
      <path d="M3 20c.8-3.4 3.2-5.2 6-5.2s5.2 1.8 6 5.2" />
      <circle cx="17" cy="9" r="2.4" />
      <path d="M16.5 14.4c2.2.3 3.8 1.9 4.5 4.6" />
    </Svg>
  );
}

function DocIcon() {
  return (
    <Svg>
      <rect x="5" y="3" width="14" height="18" rx="2" />
      <line x1="9" y1="8" x2="15" y2="8" />
      <line x1="9" y1="12" x2="15" y2="12" />
      <line x1="9" y1="16" x2="13" y2="16" />
    </Svg>
  );
}

function BandageIcon() {
  return (
    <Svg>
      <rect x="2.5" y="8" width="19" height="8" rx="4" transform="rotate(-45 12 12)" />
      <circle cx="10.6" cy="12" r=".6" />
      <circle cx="13.4" cy="12" r=".6" />
      <circle cx="12" cy="10.6" r=".6" />
      <circle cx="12" cy="13.4" r=".6" />
    </Svg>
  );
}

function FirstAidIcon() {
  return (
    <Svg>
      <rect x="3" y="7" width="18" height="13" rx="2" />
      <path d="M9 7V5a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2" />
      <line x1="12" y1="10.5" x2="12" y2="16.5" />
      <line x1="9" y1="13.5" x2="15" y2="13.5" />
    </Svg>
  );
}

function BriefcaseIcon() {
  return (
    <Svg>
      <rect x="3" y="7" width="18" height="13" rx="2" />
      <path d="M8 7V5a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2" />
      <line x1="3" y1="12" x2="21" y2="12" />
    </Svg>
  );
}

function ShieldIcon() {
  return (
    <Svg>
      <path d="M12 2L4 6v6c0 5 3.5 9.5 8 10 4.5-.5 8-5 8-10V6l-8-4z" />
      <line x1="12" y1="8" x2="12" y2="13" />
      <line x1="12" y1="16" x2="12.01" y2="16" />
    </Svg>
  );
}

function ImageIcon() {
  return (
    <Svg>
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <circle cx="8.5" cy="9.5" r="1.5" />
      <path d="m21 16-5-5-9 9" />
    </Svg>
  );
}

function CameraIcon() {
  return (
    <Svg>
      <path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z" />
      <circle cx="12" cy="13" r="4" />
    </Svg>
  );
}

function ChevronDown() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <polyline points="6 9 12 15 18 9" />
    </svg>
  );
}
