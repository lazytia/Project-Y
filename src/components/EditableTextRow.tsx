"use client";

import { useState } from "react";
import styles from "./EditableTextRow.module.css";

/**
 * One answer on an information card, with an Add/Edit that opens an editor
 * in its place: a choice where `options` are given, free text otherwise.
 * Saving it empty clears the answer.
 */
export default function EditableTextRow({
  label,
  value,
  onSave,
  options,
  maxLength = 300,
}: {
  label: string;
  /** "" when nothing is on file. */
  value: string;
  onSave: (value: string) => Promise<void>;
  options?: readonly string[];
  maxLength?: number;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(false);

  function close() {
    setDraft(null);
    setError(false);
  }

  async function save() {
    if (draft === null || saving) return;
    setSaving(true);
    setError(false);
    try {
      await onSave(draft.trim());
      setDraft(null);
    } catch {
      setError(true);
    } finally {
      setSaving(false);
    }
  }

  if (draft === null) {
    return (
      <div className={styles.row}>
        <span className={styles.label}>{label}</span>
        <span className={styles.control}>
          <span className={styles.value}>{value || "—"}</span>
          <button
            type="button"
            className={styles.editBtn}
            onClick={() => setDraft(value)}
            aria-label={`${value ? "Edit" : "Add"} ${label}`}
          >
            {value ? "Edit" : "Add"}
          </button>
        </span>
      </div>
    );
  }

  return (
    <div className={styles.editor}>
      <span className={styles.label}>{label}</span>
      {options ? (
        <select
          className={styles.field}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          disabled={saving}
          aria-label={label}
        >
          <option value="">Not set</option>
          {options.map((o) => (
            <option key={o} value={o}>{o}</option>
          ))}
        </select>
      ) : (
        <textarea
          className={styles.field}
          value={draft}
          rows={4}
          maxLength={maxLength}
          placeholder="Add notes…"
          onChange={(e) => setDraft(e.target.value)}
          disabled={saving}
          aria-label={label}
        />
      )}
      {error && <p className={styles.error}>Could not save. Please try again.</p>}
      <div className={styles.actions}>
        <button type="button" className={styles.cancel} onClick={close} disabled={saving}>
          Cancel
        </button>
        <button
          type="button"
          className={styles.save}
          onClick={() => void save()}
          disabled={saving || draft.trim() === value}
        >
          {saving ? "Saving…" : "Save"}
        </button>
      </div>
    </div>
  );
}
