import { parsePhoneNumberFromString, type CountryCode } from "libphonenumber-js";

/** Canonical phone format used everywhere a number is stored or compared:
 * digits only with a leading +. "+998 90 123-45-67" and "998901234567" must
 * be one string, or the unique index and contact matching both break. */
export function normalizePhone(raw: string): string {
  const digits = raw.replace(/[^\d]/g, "");
  return digits ? `+${digits}` : "";
}

/** True when a number has enough digits to plausibly be real. Rejects the
 * "12345" placeholders people type to get past a required field. */
export function isPlausiblePhone(raw: string): boolean {
  return raw.replace(/[^\d]/g, "").length >= 7;
}

/** The region set on the device ("uz-UZ" → UZ), used when a number is written
 * without its country code and we don't know the person's own number. */
function deviceCountry(): CountryCode | undefined {
  try {
    const region = new Intl.DateTimeFormat().resolvedOptions().locale.split("-").pop();
    return region && /^[A-Z]{2}$/.test(region) ? (region as CountryCode) : undefined;
  } catch {
    return undefined;
  }
}

export function countryOfPhone(phone: string | null | undefined): CountryCode | undefined {
  return (phone ? parsePhoneNumberFromString(phone)?.country : undefined) ?? deviceCountry();
}

/**
 * Every international form a number from an address book could mean. People
 * save friends as "90 123 45 67" or "8 912 …"; without the country code those
 * never matched a stored "+998…" / "+7…" number.
 */
export function phoneCandidates(raw: string, country: CountryCode | undefined): string[] {
  const trimmed = raw.trim().replace(/^00/, "+");
  const forms = new Set<string>();
  const parsed = parsePhoneNumberFromString(trimmed, country);
  if (parsed?.isPossible()) forms.add(parsed.number);
  // Typed with a country code but without the +.
  if (trimmed.startsWith("+") || !parsed?.isValid()) {
    const plain = normalizePhone(trimmed);
    if (plain) forms.add(plain);
  }
  return [...forms];
}

/** What to save for a number the person typed about themselves, or null when
 * it can't be read reliably (they should type it with the + and country). */
export function storedPhone(raw: string): string | null {
  const trimmed = raw.trim().replace(/^00/, "+");
  const parsed = parsePhoneNumberFromString(trimmed, deviceCountry());
  if (parsed?.isValid()) return parsed.number;
  return trimmed.startsWith("+") && isPlausiblePhone(trimmed) ? normalizePhone(trimmed) : null;
}
