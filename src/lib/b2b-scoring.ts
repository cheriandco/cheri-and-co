/** Live B2B lead scoring (milestone B-2). Pure and deterministic: the same saved retailer details always give the same score. No I/O, no AI model, no network.
 *
 *  It REUSES the existing qualification rubric in agent-logic.ts (the same five factors, the same points, the same category and metro patterns and the same
 *  temperature thresholds) and applies it to what a live retailer record actually holds. Nothing is taken from sample data and nothing is guessed:
 *    - a detail that is not recorded earns zero points (an unknown is never a positive);
 *    - "Recent engagement" cannot be measured yet (a live lead stores no engagement history, and its last-activity date only moves when someone changes the stage,
 *      so it would reward a lead for merely being new), so it is shown as not available and is left out of the maximum.
 *  The score is a prioritisation signal only. It never qualifies a lead and never moves it between stages: nothing here knows about stages. */
import { JEWELLERY_CATEGORY, METRO_LOCATION, UNNAMED_CONTACT, temperatureFor, type Factor } from "./agent-logic";
import type { Temperature } from "@/types";

/** The saved details the score reads. Blank, null and the app's "Not recorded" placeholder all mean "not recorded". */
export interface ScoreInput { category?: string | null; location?: string | null; contact?: string | null; instagram?: string | null }

export interface ScoreFactor extends Factor {
  /** Points actually earned (0 when the detail is missing or does not fit). */
  earned: number;
  /** False when the factor cannot be measured from stored data (it is not counted in the maximum). */
  measurable: boolean;
}

export interface LeadScore {
  /** 0 to 100: points earned divided by the points that can be measured, rounded. */
  score: number;
  temperature: Temperature;
  factors: ScoreFactor[];
  earned: number;
  /** The most that can be earned from stored data (the sum of the measurable factors). */
  maximum: number;
}

const recorded = (v: string | null | undefined): string | null => {
  const t = v?.trim();
  return t && !/^not recorded$/i.test(t) ? t : null;
};

/** The score for one saved retailer. See the file comment for the rules. */
export function scoreRetailer(input: ScoreInput): LeadScore {
  const category = recorded(input.category), location = recorded(input.location), contact = recorded(input.contact), instagram = recorded(input.instagram);
  const catOk = !!category && JEWELLERY_CATEGORY.test(category);
  const locOk = !!location && METRO_LOCATION.test(location);
  const named = !!contact && !UNNAMED_CONTACT.test(contact);
  const f = (label: string, ok: boolean, points: number, note: string, measurable = true): ScoreFactor => ({ label, ok, points, note, earned: ok && measurable ? points : 0, measurable });
  const factors: ScoreFactor[] = [
    f("Category fit", catOk, 30, !category ? "No category recorded" : catOk ? `${category}, relevant to the range` : `${category}, weaker fit`),
    f("Location", locOk, 20, !location ? "No location recorded" : locOk ? "Major metro in the current focus" : "Smaller city, lower priority"),
    f("Instagram presence", !!instagram, 15, instagram ? instagram : "No handle on record"),
    f("Named contact", named, 15, !contact ? "No contact recorded" : named ? "A named contact is recorded" : "Contact person not yet confirmed"),
    f("Recent engagement", false, 20, "Not available: no engagement history is recorded for live leads yet", false),
  ];
  const earned = factors.reduce((n, x) => n + x.earned, 0);
  const maximum = factors.reduce((n, x) => n + (x.measurable ? x.points : 0), 0);
  const score = Math.round((earned / maximum) * 100);
  return { score, temperature: temperatureFor(score), factors, earned, maximum };
}
