/** Typed domain models. Names mirror the conceptual entities in the brief so
 *  they can later map 1:1 onto Supabase tables. */

import type { AmazonSummary } from "@/lib/amazon/summary";
import type { B2cEnquirySummary } from "@/lib/b2c-summary";
import type { LiveKpi } from "@/lib/live-overview";

export type AgentKey = "b2c" | "b2b" | "amazon" | "content" | "crm";

export type AgentStatus = "active" | "idle" | "attention";

export interface Agent {
  key: AgentKey;
  name: string;
  status: AgentStatus;
  lastActivity: string;
  actionsToday: number;
  latestAction: string;
}

export type Range = "today" | "7d" | "30d" | "90d" | "custom";

export interface Kpi {
  id: string;
  label: string;
  value: number;
  change: number; // percent vs previous period
  /** The previous-period value behind `change` (sample KPIs only). The range selector scales it together with `value`. */
  prior?: number;
  comparison: string;
  spark: number[];
  href: string;
}

export interface TrendPoint {
  label: string;
  b2c: number;
  b2b: number;
}
export type TrendSeries = Record<"7d" | "30d" | "90d", TrendPoint[]>;

export type PipelineStage =
  | "new"
  | "qualified"
  | "contacted"
  | "interested"
  | "negotiation"
  | "won"
  | "lost";

export interface FunnelStage {
  stage: PipelineStage;
  label: string;
  count: number;
}

export interface Deal {
  id: string;
  retailerId: string;
  business: string;
  location: string;
  stage: PipelineStage;
  score: number;
  owner: string;
  updated: string;
  /** Live organisations only: false when no score has been saved yet (older leads), so the screen can say "Not scored" instead of showing 0. */
  scored?: boolean;
}

export type EnquiryStatus = "new" | "ai_replied" | "needs_human" | "resolved";

export interface Enquiry {
  id: string;
  customerId: string;
  customer: string;
  handle: string;
  message: string;
  time: string;
  status: EnquiryStatus;
  product: string;
  handler: "AI" | "Human";
}

export interface Message {
  id: string;
  from: "customer" | "ai" | "human";
  text: string;
  time: string;
}

export interface Conversation extends Enquiry {
  messages: Message[];
}

export type Temperature = "HOT" | "WARM" | "COLD";

/** How a live lead's score was worked out from its saved details (see src/lib/b2b-scoring.ts). Absent for the sample demo. */
export interface RetailerScoring {
  /** False until a score has been saved on the lead (older leads stay unscored until their details are next saved). */
  scored: boolean;
  /** The score the saved details give now, with the points behind it. */
  computedScore: number;
  computedTemperature: Temperature;
  earned: number;
  maximum: number;
  factors: { label: string; ok: boolean; points: number; earned: number; measurable: boolean; note: string }[];
}

export interface Retailer {
  id: string;
  business: string;
  location: string;
  category: string;
  score: number;
  temperature: Temperature;
  status: string;
  lastActivity: string;
  contact: string;
  email: string;
  phone: string;
  instagram: string;
  website: string;
  mapsUrl: string;
  qualification: string;
  stage: PipelineStage;
  scoring?: RetailerScoring;
  /** Live organisations only: the lead behind this retailer (its latest), and when it last had activity (ISO). Absent in the sample demo. */
  leadId?: string;
  lastActivityAt?: string;
}

export interface Customer {
  id: string;
  name: string;
  instagram: string;
  phone: string;
  email: string;
  city: string;
  firstSeen: string;
  interests: string[];
  amazonClicks: number;
  flipkartClicks: number;
  purchases: number;
}

export interface Product {
  id: string;
  name: string;
  sku: string;
  category: string;
  /** null when the price has not been entered (the database allows it). */
  price: number | null;
  /** null when the stock level has not been entered. */
  stock: number | null;
  channels: string[];
  status: "active" | "draft" | "low_stock" | "archived";
  /** Optional free text (live catalogue only; the sample catalogue has none). */
  description?: string | null;
  /** Optional https link to a picture (live catalogue only). A link, not an uploaded file. */
  imageUrl?: string | null;
}

export type ContentStatus =
  | "draft"
  | "in_review"
  | "approved"
  | "scheduled"
  | "published"
  | "rejected";

export type ThumbTone = "blush" | "rose" | "sand" | "sage" | "plum" | "pearl";

export interface ContentItem {
  id: string;
  name: string;
  platform: "Instagram" | "Pinterest" | "Email" | "Amazon A+";
  type: "Reel" | "Carousel" | "Post" | "Story" | "Newsletter" | "Listing";
  date: string;
  status: ContentStatus;
  tone: ThumbTone;
  reach?: number;
  engagement?: number;
}

export type ApprovalStatus = "pending" | "approved" | "rejected" | "executed";

/** Set on approvals created by the Content & Marketing Agent so the claim guard can re-check them on approval. */
export interface ContentApprovalMeta {
  kind: "content_draft" | "b2b_followup" | "b2c_followup" | "b2c_reply" | "amazon_insight";
  subject: string;
  isSample: boolean;
  allowedClaims: string[];
  /** Set on agent suggestions (kind "b2b_followup"): which agent drafted it and the record it is about. */
  agent?: string;
  ref?: string;
  /** Set on content drafts whose text parts were written by an AI model (a person still approves them). */
  aiAssisted?: boolean;
  aiModel?: string;
  aiPromptVersion?: string;
}

export interface Approval {
  id: string;
  title: string;
  type: "Instagram reply" | "B2C Reply" | "B2C Follow-up" | "B2B outreach" | "Content" | "Amazon listing" | "Pricing change" | "Amazon insight";
  generatedBy: AgentKey;
  created: string;
  status: ApprovalStatus;
  preview: string;
  tone: ThumbTone;
  meta?: ContentApprovalMeta;
}

export interface AuditEntry {
  id: string;
  approvalId: string;
  action: "approve" | "reject" | "edit";
  actor: string;
  at: string;
  note?: string;
}

export type Level = "high" | "medium" | "low";

export interface AmazonRow {
  id: string;
  product: string;
  demand: Level;
  competition: Level;
  avgPrice: number;
  opportunity: number;
  recommendation: string;
}

export interface AmazonCompetitor {
  id: string;
  brand: string;
  asin: string;
  price: number;
  rating: number;
  reviews: number;
  rank: string;
}

export interface AmazonReview {
  id: string;
  product: string;
  rating: number;
  theme: string;
  sentiment: "positive" | "neutral" | "negative";
  excerpt: string;
}

export interface AmazonPricing {
  id: string;
  product: string;
  ourPrice: number;
  marketLow: number;
  marketHigh: number;
  suggested: number;
}

export interface AmazonListing {
  id: string;
  product: string;
  asin: string;
  titleScore: number;
  imageScore: number;
  status: "live" | "needs_work" | "draft";
}

export type Priority = "high" | "medium" | "low";

export interface Task {
  id: string;
  title: string;
  source: string;
  due: string;
  priority: Priority;
  assignee: string;
  status: "open" | "done" | "postponed";
  href: string;
  /** The due date as stored (ISO). Live tasks only; `due` is the label for people. The overdue badge reads this, never the label. */
  dueAt?: string | null;
}

export interface Activity {
  id: string;
  at: string;
  actor: string;
  text: string;
  /** Agent that produced the entry, when it came from one. */
  agent?: AgentKey;
  /** Retailer or customer the entry is about (used for profile timelines). */
  ref?: string;
}

export interface AppNotification {
  id: string;
  kind:
    | "approvals"
    | "followups"
    | "b2b"
    | "amazon"
    | "integration"
    | "error";
  title: string;
  detail: string;
  time: string;
  href: string;
}

export interface BrandRule {
  id: string;
  title: string;
  detail: string;
}

export interface User {
  name: string;
  role: string;
  email: string;
}

export interface ReportSection {
  id: string;
  label: string;
  /** `change` is null when there is nothing to compare with (for example no sales in the previous period). */
  metrics: { label: string; value: string; change: number | null }[];
  series: { label: string; value: number }[];
  seriesTitle: string;
  /** How the figures are defined, shown under the cards. Only set for live data. */
  note?: string;
}

export interface DashboardSummary {
  kpis: Kpi[];
  funnel: FunnelStage[];
  trend: TrendSeries;
  agents: Agent[];
  enquiries: Enquiry[];
  retailers: Retailer[];
  content: ContentItem[];
  approvals: Approval[];
  amazon: AmazonRow[];
  /** Live organisations only: what is actually stored for Amazon (A-1). Absent for the demo, which uses `amazon` (sample rows). */
  amazonLive?: AmazonSummary | null;
  /** Live organisations only: counts of the customer enquiries stored for B2C. Absent for the demo, which uses `enquiries` (sample conversations). */
  b2cLive?: B2cEnquirySummary | null;
  /** Live organisations only: the KPI row, each figure a count of the organisation's own records (null = could not be read). Absent for the demo, which uses `kpis`. */
  liveKpis?: LiveKpi[];
  tasks: Task[];
}

export const ORDER_CHANNELS = ["instagram", "amazon", "flipkart", "b2b", "other"] as const;
export type OrderChannel = (typeof ORDER_CHANNELS)[number];
export const ORDER_STATUSES = ["new", "paid", "shipped", "delivered", "cancelled", "returned"] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

/** One row of the `orders` table. `lineItems` is free-form JSON: the schema defines no shape for it. */
export interface Order {
  id: string;
  customerId: string | null;
  retailerId: string | null;
  channel: OrderChannel;
  status: OrderStatus;
  total: number;
  lineItems: Record<string, unknown>[];
  orderedAt: string;
}
