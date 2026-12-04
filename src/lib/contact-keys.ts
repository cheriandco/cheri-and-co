/** Small normalisers used to spot the same retailer entered twice (same phone or same website). Pure: no network, no database. */

/** Hosts that say nothing about which business owns a page, so a shared host is never evidence of a duplicate. */
const SHARED_HOSTS = new Set(["facebook.com", "instagram.com", "linktr.ee", "wa.me", "whatsapp.com", "google.com", "goo.gl", "g.page", "business.site", "youtube.com", "linkedin.com", "x.com", "twitter.com", "justdial.com", "indiamart.com", "sulekha.com", "wixsite.com", "blogspot.com", "weebly.com", "shopify.com", "myshopify.com"]);

/** The last ten digits of a phone number, or undefined when there are fewer than seven digits. */
export function phoneKey(raw: string | undefined | null): string | undefined {
  const d = (raw ?? "").replace(/\D/g, "");
  return d.length >= 7 ? d.slice(-10) : undefined;
}

/** The host of a website without "www.", or undefined when it is not a usable business domain (a social page or a directory). */
export function websiteDomain(raw: string | undefined | null): string | undefined {
  const t = (raw ?? "").trim();
  if (!t) return undefined;
  let host = "";
  try { host = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(t) ? t : `https://${t}`).hostname.toLowerCase(); } catch { return undefined; }
  host = host.replace(/^www\./, "");
  if (!host.includes(".")) return undefined;
  for (const shared of SHARED_HOSTS) if (host === shared || host.endsWith(`.${shared}`)) return undefined;
  return host;
}
