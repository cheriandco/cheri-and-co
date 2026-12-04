/** Click-to-WhatsApp links. A link only OPENS a chat on the person's own device with the text pre-filled; the person presses send.
 *  Nothing here sends, schedules or automates a message. WhatsApp stays human-initiated. */

/** Digits only, with a country code. A 10-digit Indian mobile number (starting 6-9) gets +91; a leading 0 is dropped; anything else must already carry its country code. */
export function normalisePhone(raw: string | null | undefined, defaultCountry = "91"): string | null {
  if (!raw) return null;
  if (/not recorded|to be confirmed/i.test(raw)) return null;
  let d = raw.replace(/[^\d+]/g, "");
  const international = d.startsWith("+");
  d = d.replace(/\D/g, "");
  if (international) return d.length >= 11 && d.length <= 15 ? d : null;
  if (d.startsWith("00")) d = d.slice(2);
  else if (d.startsWith("0") && d.length === 11) d = d.slice(1);
  if (d.length === 10 && /^[6-9]/.test(d)) return defaultCountry + d;
  return d.length >= 11 && d.length <= 15 ? d : null;
}

/** https://wa.me/<digits>?text=<message>, or null when there is no usable number. The message is only a draft the person can edit. */
export function whatsappLink(phone: string | null | undefined, message?: string): string | null {
  const n = normalisePhone(phone);
  if (!n) return null;
  const text = message?.trim();
  return `https://wa.me/${n}${text ? `?text=${encodeURIComponent(text.slice(0, 1000))}` : ""}`;
}

/** The first outreach message for a retailer. A template a person edits and sends themselves. It never states a price, a discount or terms:
 *  wholesale prices are shared only after the owner approves the buyer. */
export function whatsappDraftFor(r: { business: string; contact?: string | null }): string {
  const known = r.contact && r.contact.trim() && !/not recorded|to be confirmed/i.test(r.contact);
  const name = known ? r.contact!.trim().split(/\s+/)[0] : "there";
  return `Hi ${name}, this is Ayush from Cheri & Co. We make everyday Korean-inspired jewellery and fashion accessories, and I think they could suit ${r.business}. Could I share our catalogue with you?`;
}
