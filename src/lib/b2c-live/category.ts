/** Maps free-text product or enquiry wording to one of the catalogue's fixed categories, or undefined.
 *  Used to match a customer's enquiry to catalogue products. No wording is invented: an unknown category stays undefined. */
import type { ContentCategory } from "@/types/content-agent";

export function contentCategoryFor(text: string | null | undefined): ContentCategory | undefined {
  const t = (text ?? "").toLowerCase();
  if (/pendant/.test(t)) return "chain_pendant";
  if (/ear\s?ring|earring|stud|hoop|jhumk/.test(t)) return "earrings";
  if (/bracelet|bangle|kada/.test(t)) return "bracelet";
  if (/watch/.test(t)) return "watch_combo";
  if (/hair|clip|scrunch/.test(t)) return "hair_accessory";
  if (/chain|necklace/.test(t)) return "chain";
  if (/\bring/.test(t)) return "ring";
  return undefined;
}
