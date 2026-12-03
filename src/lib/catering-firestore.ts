/**
 * Firestore mirror for catering orders.
 *
 * Every catering order fetched from or written to Square is also persisted
 * in the `catering_orders` collection (keyed by Square order ID) so we
 * have a full local record including edit history.
 *
 * Collection: catering_orders/{squareOrderId}
 * Sub-collection: catering_orders/{squareOrderId}/history/{auto-id}
 */
import { FieldValue, type DocumentData } from "firebase-admin/firestore";
import { adminDb } from "@/lib/firebase-admin";
import {
  CATERING_DETAILS_KEYS,
  type CateringDetailsOverride,
  type CateringMenuEdit,
  type CateringOrder,
} from "@/lib/catering-orders";

const COLLECTION = "catering_orders";

/** Serialise a CateringOrder into a plain object safe for Firestore. */
function toDoc(order: CateringOrder) {
  return {
    squareOrderId: order.id,
    clientName: order.clientName,
    status: order.status,
    deliveryDateISO: order.deliveryDateISO,
    deliveryTime: order.deliveryTime,
    guestsCount: order.guestsCount,
    totalAmount: order.totalAmount,
    contactName: order.contactName ?? null,
    contactPhone: order.contactPhone ?? null,
    contactEmail: order.contactEmail ?? null,
    deliveryAddressLines: order.deliveryAddressLines,
    notes: order.notes,
    menu: order.menu.map((m) => ({
      name: m.name,
      qty: m.qty,
      unitPrice: m.unitPrice ?? null,
      category: m.category ?? null,
      modifiers: m.modifiers ?? [],
    })),
    fulfillmentType: order.fulfillmentType ?? null,
    companyName: order.companyName ?? null,
    orderMethod: order.orderMethod ?? null,
    paymentStatus: order.paymentStatus ?? null,
    utensilsCount: order.utensilsCount ?? null,
    dietaryNotes: order.dietaryNotes ?? null,
    readyByTime: order.readyByTime ?? null,
    updatedAt: FieldValue.serverTimestamp(),
  };
}

/**
 * Save (upsert) a single catering order to Firestore.
 * Called after every Square fetch/create/update.
 */
export async function syncOrderToFirestore(
  order: CateringOrder,
  action: "fetched" | "created" | "updated" | "cancelled" = "fetched",
) {
  try {
    const db = adminDb();
    const ref = db.collection(COLLECTION).doc(order.id);
    const doc = toDoc(order);

    // merge:true still overwrites any field present in the payload, so
    // createdAt has to be left out once the doc has one or every sync
    // re-dates the order to "now".
    const [snap] = await db.getAll(ref, { fieldMask: ["createdAt"] });
    await ref.set(
      snap?.get("createdAt") ? doc : { ...doc, createdAt: FieldValue.serverTimestamp() },
      { merge: true },
    );

    // Append to the history sub-collection so we have a full audit trail.
    await ref.collection("history").add({
      ...doc,
      action,
      timestamp: FieldValue.serverTimestamp(),
    });
  } catch (err) {
    // Best-effort — don't let Firestore failures break the API response.
    console.error("[catering-firestore] sync failed:", err);
  }
}

/**
 * Get the owner's note for a given order.
 */
export async function getOwnerNote(orderId: string): Promise<string> {
  try {
    const db = adminDb();
    const snap = await db.collection(COLLECTION).doc(orderId).get();
    if (!snap.exists) return "";
    return (snap.data()?.ownerNote as string) ?? "";
  } catch (err) {
    console.error("[catering-firestore] getOwnerNote failed:", err);
    return "";
  }
}

/**
 * Save (only) the owner's note for a given order + append to history.
 */
export async function saveOwnerNoteToFirestore(
  orderId: string,
  ownerNote: string,
): Promise<void> {
  const db = adminDb();
  const ref = db.collection(COLLECTION).doc(orderId);

  await ref.set(
    {
      ownerNote,
      updatedAt: FieldValue.serverTimestamp(),
    },
    { merge: true },
  );

  await ref.collection("history").add({
    action: "owner_note_updated",
    ownerNote,
    timestamp: FieldValue.serverTimestamp(),
  });
}

const HIDDEN_COLLECTION = "catering_hidden";

/**
 * Mark a Square order as "hidden" in our app only — the source of
 * truth stays in Square (owner direction: Square must never be
 * mutated by the app). The calendar filters these out on read.
 */
export async function hideCateringOrder(
  orderId: string,
  hiddenBy: string | null,
): Promise<void> {
  await adminDb()
    .collection(HIDDEN_COLLECTION)
    .doc(orderId)
    .set(
      {
        hiddenAt: FieldValue.serverTimestamp(),
        hiddenBy: hiddenBy ?? null,
      },
      { merge: true },
    );
}

/** Return the set of Square order IDs the owner has hidden from the app. */
export async function fetchHiddenOrderIds(): Promise<Set<string>> {
  try {
    const snap = await adminDb().collection(HIDDEN_COLLECTION).get();
    return new Set(snap.docs.map((d) => d.id));
  } catch (err) {
    console.warn("[catering-firestore] hidden lookup failed:", err);
    return new Set();
  }
}

const SCHEDULE_COLLECTION = "catering_schedule";

/**
 * Owner-supplied date/time for a catering job.
 *
 * Square is the source of truth and is never mutated by this app, so when
 * the owner corrects a pickup/delivery slot we store it here and overlay it
 * on top of the Square order on read — same pattern as `catering_hidden`.
 */
export type CateringScheduleOverride = {
  /** Local YYYY-MM-DD in the venue's timezone. */
  deliveryDateISO: string;
  /** Human label, e.g. "11:30 AM". */
  deliveryTime: string;
};

function toScheduleOverride(data: DocumentData | undefined): CateringScheduleOverride | null {
  const date = typeof data?.deliveryDateISO === "string" ? data.deliveryDateISO : "";
  const time = typeof data?.deliveryTime === "string" ? data.deliveryTime : "";
  if (!date && !time) return null;
  return { deliveryDateISO: date, deliveryTime: time };
}

/** Overlay an override onto a Square order. Pure — safe to call with null. */
export function applyScheduleOverride(
  order: CateringOrder,
  override: CateringScheduleOverride | null | undefined,
): CateringOrder {
  if (!override) return order;
  return {
    ...order,
    deliveryDateISO: override.deliveryDateISO || order.deliveryDateISO,
    deliveryTime: override.deliveryTime || order.deliveryTime,
  };
}

/** Save the owner's date/time override + append to the order's history. */
export async function saveScheduleOverride(
  orderId: string,
  override: CateringScheduleOverride,
  updatedBy: string | null,
): Promise<void> {
  const db = adminDb();
  await db
    .collection(SCHEDULE_COLLECTION)
    .doc(orderId)
    .set(
      {
        ...override,
        updatedAt: FieldValue.serverTimestamp(),
        updatedBy: updatedBy ?? null,
      },
      { merge: true },
    );

  await db.collection(COLLECTION).doc(orderId).collection("history").add({
    action: "schedule_overridden",
    ...override,
    updatedBy: updatedBy ?? null,
    timestamp: FieldValue.serverTimestamp(),
  });
}

/** Drop the override so the order falls back to Square's own date/time. */
export async function clearScheduleOverride(
  orderId: string,
  clearedBy: string | null,
): Promise<void> {
  const db = adminDb();
  await db.collection(SCHEDULE_COLLECTION).doc(orderId).delete();
  await db.collection(COLLECTION).doc(orderId).collection("history").add({
    action: "schedule_override_cleared",
    updatedBy: clearedBy ?? null,
    timestamp: FieldValue.serverTimestamp(),
  });
}

/** Read one order's override, or null when the owner hasn't set one. */
export async function getScheduleOverride(
  orderId: string,
): Promise<CateringScheduleOverride | null> {
  try {
    const snap = await adminDb().collection(SCHEDULE_COLLECTION).doc(orderId).get();
    if (!snap.exists) return null;
    return toScheduleOverride(snap.data());
  } catch (err) {
    console.warn("[catering-firestore] schedule lookup failed:", err);
    return null;
  }
}

/** Read every override at once (used by the list endpoint). */
export async function fetchScheduleOverrides(): Promise<Map<string, CateringScheduleOverride>> {
  const map = new Map<string, CateringScheduleOverride>();
  try {
    const snap = await adminDb().collection(SCHEDULE_COLLECTION).get();
    for (const doc of snap.docs) {
      const override = toScheduleOverride(doc.data());
      if (override) map.set(doc.id, override);
    }
  } catch (err) {
    console.warn("[catering-firestore] schedule bulk lookup failed:", err);
  }
  return map;
}

const DETAILS_COLLECTION = "catering_details";

/**
 * Owner-supplied order details — name, company, phone, email, pickup or
 * delivery, delivery address, utensils and the ready-by time.
 *
 * Same pattern as `catering_hidden` and `catering_schedule`: Square is the
 * source of truth and is never mutated, so what the owner enters is stored
 * here and overlaid on the Square order on read (see applyDetailsOverride in
 * lib/catering-orders). A document holds only the fields the owner has set.
 */
/** An owner's stored item list, keeping only well-formed lines. */
function readMenuEdit(raw: unknown): CateringMenuEdit[] {
  if (!Array.isArray(raw)) return [];
  const out: CateringMenuEdit[] = [];
  for (const line of raw) {
    if (!line || typeof line !== "object") continue;
    const { name, qty, modifiers } = line as Record<string, unknown>;
    if (typeof name !== "string" || !name.trim()) continue;
    if (typeof qty !== "number" || !Number.isInteger(qty) || qty < 1) continue;
    const mods = Array.isArray(modifiers)
      ? modifiers.filter((m): m is string => typeof m === "string" && m.trim() !== "")
      : [];
    out.push({ name, qty, ...(mods.length > 0 ? { modifiers: mods } : {}) });
  }
  return out;
}

function toDetailsOverride(data: DocumentData | undefined): CateringDetailsOverride | null {
  if (!data) return null;
  const out: CateringDetailsOverride = {};
  for (const key of ["clientName", "companyName", "contactPhone", "contactEmail", "deliveryAddress", "readyByTime"] as const) {
    const v = data[key];
    if (typeof v === "string" && v.trim()) out[key] = v;
  }
  if (data.fulfillmentType === "PICKUP" || data.fulfillmentType === "DELIVERY") {
    out.fulfillmentType = data.fulfillmentType;
  }
  if (typeof data.utensilsCount === "number" && Number.isFinite(data.utensilsCount)) {
    out.utensilsCount = data.utensilsCount;
  }
  const menu = readMenuEdit(data.menu);
  if (menu.length > 0) out.menu = menu;
  return Object.keys(out).length > 0 ? out : null;
}

/**
 * Save a details patch + append it to the order's history. A `null` value
 * removes that field's override; a key that is absent is left as it was.
 * Resolves with the override as it now stands.
 */
export async function saveDetailsOverride(
  orderId: string,
  patch: CateringDetailsOverride,
  updatedBy: string | null,
): Promise<CateringDetailsOverride | null> {
  const db = adminDb();
  const payload: Record<string, unknown> = {
    updatedAt: FieldValue.serverTimestamp(),
    updatedBy: updatedBy ?? null,
  };
  for (const key of CATERING_DETAILS_KEYS) {
    if (!(key in patch)) continue;
    const value = patch[key];
    payload[key] = value === null || value === undefined ? FieldValue.delete() : value;
  }
  const ref = db.collection(DETAILS_COLLECTION).doc(orderId);
  await ref.set(payload, { merge: true });

  await db.collection(COLLECTION).doc(orderId).collection("history").add({
    action: "details_overridden",
    patch,
    updatedBy: updatedBy ?? null,
    timestamp: FieldValue.serverTimestamp(),
  });

  return toDetailsOverride((await ref.get()).data());
}

/** Read one order's details override, or null when the owner hasn't set any. */
export async function getDetailsOverride(
  orderId: string,
): Promise<CateringDetailsOverride | null> {
  try {
    const snap = await adminDb().collection(DETAILS_COLLECTION).doc(orderId).get();
    return snap.exists ? toDetailsOverride(snap.data()) : null;
  } catch (err) {
    console.warn("[catering-firestore] details lookup failed:", err);
    return null;
  }
}

/** Read every details override at once (used by the list and summary endpoints). */
export async function fetchDetailsOverrides(): Promise<Map<string, CateringDetailsOverride>> {
  const map = new Map<string, CateringDetailsOverride>();
  try {
    const snap = await adminDb().collection(DETAILS_COLLECTION).get();
    for (const doc of snap.docs) {
      const override = toDetailsOverride(doc.data());
      if (override) map.set(doc.id, override);
    }
  } catch (err) {
    console.warn("[catering-firestore] details bulk lookup failed:", err);
  }
  return map;
}

/**
 * Batch-sync multiple orders (used by the list endpoint).
 */
export async function syncOrdersToFirestore(orders: CateringOrder[]) {
  try {
    if (orders.length === 0) return;
    const db = adminDb();
    const refs = orders.map((o) => db.collection(COLLECTION).doc(o.id));
    // See syncOrderToFirestore: createdAt must survive later syncs untouched.
    const snaps = await db.getAll(...refs, { fieldMask: ["createdAt"] });
    const batch = db.batch();
    orders.forEach((order, i) => {
      const doc = toDoc(order);
      batch.set(
        refs[i],
        snaps[i]?.get("createdAt") ? doc : { ...doc, createdAt: FieldValue.serverTimestamp() },
        { merge: true },
      );
    });
    await batch.commit();
  } catch (err) {
    console.error("[catering-firestore] batch sync failed:", err);
  }
}
