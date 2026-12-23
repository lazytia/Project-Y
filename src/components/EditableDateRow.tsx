"use client";

import { useState } from "react";
import { fmtDateWithDay, todayIso } from "@/lib/staff-display";
import styles from "./EditableDateRow.module.css";

/**
 * One date on an information card, with an Add/Edit beside it.
 *
 * The real date input lies invisibly over the value, so a tap lands on it
 * directly: iPhones do not reliably open the date wheel when a button asks
 * for it through showPicker(). The wheel reports every date it passes, so
 * nothing is saved until Save is pressed.
 */
export default function EditableDateRow({
  label,
  value,
  onSave,
  accent = false,
  allowFuture = false,
  placeholder,
}: {
  label: string;
  /** YYYY-MM-DD, or "" when no date is on file. */
  value: string;
  onSave: (iso: string) => Promise<void>;
  /** Show the date in the accent colour, as InfoRow does. */
  accent?: boolean;
  /** A last working day may still be ahead; a notice already given may not. */
  allowFuture?: boolean;
  /** Said in place of the dash when there is no date to show. */
  placeholder?: string;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const shown = draft ?? value;
  const changed = draft !== null && draft !== value;
  // iOS shows dates past `max` on its wheel, so the limit is checked here too.
  const inFuture = !allowFuture && changed && shown > todayIso();

  async function save() {
    if (!changed || !draft || inFuture || saving) return;
    setSaving(true);
    setError(null);
    try {
      await onSave(draft);
      setDraft(null);
    } catch {
      setError("Could not save the date. Please try again.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className={styles.row}>
      <div className={styles.line}>
        <span className={styles.label}>{label}</span>
        <span className={styles.control}>
          <span className={`${styles.value} ${accent ? styles.valueAccent : ""}`}>{shown || !placeholder ? fmtDateWithDay(shown) : placeholder}</span>
          <span className={styles.editPill} aria-hidden="true">{value ? "Edit" : "Add"}</span>
          <input
            type="date"
            className={styles.input}
            value={shown}
            max={allowFuture ? undefined : todayIso()}
            onChange={(e) => {
              if (!e.target.value) return;
              setDraft(e.target.value);
              setError(null);
            }}
            disabled={saving}
            aria-label={label}
          />
        </span>
      </div>
      {inFuture && <p className={styles.error}>This date cannot be in the future.</p>}
      {error && <p className={styles.error}>{error}</p>}
      {changed && (
        <div className={styles.actions}>
          <button
            type="button"
            className={styles.cancel}
            onClick={() => { setDraft(null); setError(null); }}
            disabled={saving}
          >
            Cancel
          </button>
          <button
            type="button"
            className={styles.save}
            onClick={() => void save()}
            disabled={saving || inFuture}
          >
            {saving ? "Saving…" : "Save"}
          </button>
        </div>
      )}
    </div>
  );
}
