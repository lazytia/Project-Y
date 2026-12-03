/**
 * Validation for the owner's catering order details.
 *
 * Kept apart from the route so the rules can be read, and tested, without a
 * request: the route parses and authorises, this decides what is acceptable.
 */
import {
  CATERING_DETAILS_KEYS,
  toTimeLabel,
  type CateringDetailsOverride,
  type CateringMenuEdit,
} from "@/lib/catering-orders";

const TEXT_LIMITS = {
  clientName: 120,
  companyName: 120,
  contactEmail: 120,
  deliveryAddress: 300,
} as const;

// Digits and the punctuation people type into a phone number — no letters, so
// a stray name can't end up in a field that becomes a tel: link.
const PHONE_RE = /^[0-9+()\-.\s]{3,40}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const MENU_LIMITS = { lines: 100, name: 120, qty: 9999, modifiers: 10, modifier: 80 } as const;

/**
 * An owner's item list: every line a name and a whole quantity, options as
 * short text. An empty list means "show Square's items again".
 */
function parseMenuEdit(raw: unknown): { ok: true; menu: CateringMenuEdit[] } | { ok: false; error: string } {
  if (!Array.isArray(raw)) return { ok: false, error: "menu must be a list of items." };
  if (raw.length > MENU_LIMITS.lines) return { ok: false, error: `At most ${MENU_LIMITS.lines} items.` };
  const menu: CateringMenuEdit[] = [];
  for (const line of raw) {
    if (!line || typeof line !== "object") return { ok: false, error: "Each item needs a name and a quantity." };
    const { name, qty, modifiers } = line as Record<string, unknown>;
    const trimmed = typeof name === "string" ? name.trim() : "";
    if (!trimmed) return { ok: false, error: "Every item needs a name." };
    if (trimmed.length > MENU_LIMITS.name) {
      return { ok: false, error: `Item names are at most ${MENU_LIMITS.name} characters.` };
    }
    const n = typeof qty === "number" ? qty : Number(qty);
    if (!Number.isInteger(n) || n < 1 || n > MENU_LIMITS.qty) {
      return { ok: false, error: `${trimmed}: the quantity must be a whole number from 1 to ${MENU_LIMITS.qty}.` };
    }
    const mods = Array.isArray(modifiers)
      ? modifiers
          .filter((m): m is string => typeof m === "string")
          .map((m) => m.trim())
          .filter(Boolean)
      : [];
    if (mods.length > MENU_LIMITS.modifiers || mods.some((m) => m.length > MENU_LIMITS.modifier)) {
      return { ok: false, error: `${trimmed}: too many options, or one is too long.` };
    }
    menu.push({ name: trimmed, qty: n, ...(mods.length > 0 ? { modifiers: mods } : {}) });
  }
  return { ok: true, menu };
}

export type ParsedDetails =
  | { ok: true; patch: CateringDetailsOverride }
  | { ok: false; error: string };

/**
 * Validate a details body field by field. A field that is null or blank means
 * "use Square's value" and is returned as null; a key that is absent is left
 * out so the stored value is not touched.
 */
export function parseDetailsPatch(body: Record<string, unknown>): ParsedDetails {
  const patch: CateringDetailsOverride = {};

  for (const key of CATERING_DETAILS_KEYS) {
    if (!(key in body)) continue;
    const raw = body[key];
    const blank = raw === null || (typeof raw === "string" && raw.trim() === "");

    if (key === "menu") {
      if (blank) {
        patch.menu = null;
        continue;
      }
      const parsed = parseMenuEdit(raw);
      if (!parsed.ok) return parsed;
      patch.menu = parsed.menu.length > 0 ? parsed.menu : null;
      continue;
    }

    if (key === "utensilsCount") {
      if (blank) {
        patch.utensilsCount = null;
        continue;
      }
      const n = typeof raw === "number" ? raw : Number(raw);
      if (!Number.isInteger(n) || n < 0 || n > 9999) {
        return { ok: false, error: "utensilsCount must be a whole number from 0 to 9999." };
      }
      patch.utensilsCount = n;
      continue;
    }

    if (blank) {
      patch[key] = null;
      continue;
    }
    if (typeof raw !== "string") return { ok: false, error: `${key} must be text.` };
    const value = raw.trim();

    switch (key) {
      case "fulfillmentType":
        if (value !== "PICKUP" && value !== "DELIVERY") {
          return { ok: false, error: "fulfillmentType must be PICKUP or DELIVERY." };
        }
        patch.fulfillmentType = value;
        break;
      case "readyByTime": {
        // The client sends the raw <input type="time"> value; we own the
        // display format so it reads the same as a Square-sourced time.
        const label = toTimeLabel(value);
        if (!label) return { ok: false, error: "readyByTime must be HH:MM (24h)." };
        patch.readyByTime = label;
        break;
      }
      case "contactPhone":
        if (!PHONE_RE.test(value)) return { ok: false, error: "That phone number doesn't look right." };
        patch.contactPhone = value;
        break;
      case "contactEmail":
        if (value.length > TEXT_LIMITS.contactEmail || !EMAIL_RE.test(value)) {
          return { ok: false, error: "That email address doesn't look right." };
        }
        patch.contactEmail = value;
        break;
      default: {
        // clientName, companyName, deliveryAddress
        if (value.length > TEXT_LIMITS[key]) {
          return { ok: false, error: `${key} is too long (max ${TEXT_LIMITS[key]}).` };
        }
        patch[key] = value;
      }
    }
  }

  if (Object.keys(patch).length === 0) {
    return { ok: false, error: "Nothing to save." };
  }
  return { ok: true, patch };
}
