import { deny, errorResponse } from "@/lib/auth/access";
import { writePermission } from "@/lib/auth/roles";
import { NextResponse } from "next/server";
import * as s from "@/services";
import { isOrderStatus, isStage, parseCustomerInput, parseLostReason, parseProductInput, parseRetailerInput, readJson, str } from "@/lib/validate";

type Ctx = { params: Promise<{ resource: string; id: string }> };

export async function GET(_req: Request, ctx: Ctx) {
  const denied = await deny("data:read", _req);
  if (denied) return denied;
  const { resource, id } = await ctx.params;
  const row =
    resource === "customers" ? await s.getCustomer(id)
    : resource === "retailers" || resource === "leads" ? await s.getRetailer(id)
    : resource === "products" ? await s.getProduct(id)
    : resource === "orders" ? await s.getOrder(id)
    : undefined;
  if (!row) return NextResponse.json({ error: "Not found" }, { status: 404 });
  return NextResponse.json(row);
}

/** Only products can be deleted here. Owner and admin only (`products:delete`); the organisation comes from the session. */
export async function DELETE(req: Request, ctx: Ctx) {
  const { resource, id } = await ctx.params;
  if (resource !== "products") return NextResponse.json({ error: "Not found" }, { status: 404 });
  const denied = await deny("products:delete", req);
  if (denied) return denied;
  try {
    const removed = await s.deleteProduct(id);
    return removed ? NextResponse.json({ deleted: true }) : NextResponse.json({ error: "Not found" }, { status: 404 });
  } catch (e) { return errorResponse(e); }
}

export async function PATCH(req: Request, ctx: Ctx) {
  const { resource, id } = await ctx.params;
  const denied = await deny(writePermission(resource), req);
  if (denied) return denied;
  const body = await readJson(req);
  if (!body) return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });

  if (resource === "orders") {
    if (!isOrderStatus(body.status)) return NextResponse.json({ error: "Invalid status" }, { status: 400 });
    try {
      const order = await s.updateOrderStatus(id, body.status);
      return order ? NextResponse.json(order) : NextResponse.json({ error: "Not found" }, { status: 404 });
    } catch (e) { return errorResponse(e); }
  }
  if (resource === "products") {
    const input = parseProductInput(body);
    if (!input) return NextResponse.json({ error: "Invalid product" }, { status: 400 });
    try {
      const product = await s.updateProduct(id, input);
      return product ? NextResponse.json(product) : NextResponse.json({ error: "Not found" }, { status: 404 });
    } catch (e) { return errorResponse(e); }
  }
  if (resource === "tasks") {
    const status = body.status;
    if (status !== undefined && status !== "open" && status !== "done" && status !== "postponed")
      return NextResponse.json({ error: "Invalid status" }, { status: 400 });
    try {
      if ("assigneeId" in body && body.assigneeId !== null && typeof body.assigneeId !== "string") return NextResponse.json({ error: "Invalid assignee" }, { status: 400 });
      const assigneeId = "assigneeId" in body ? (body.assigneeId as string | null) : undefined;
      const task = await s.updateTask(id, { status, due: str(body.due, 60) ?? undefined, assignee: str(body.assignee, 60) ?? undefined, ...(assigneeId !== undefined ? { assigneeId } : {}) });
      return task ? NextResponse.json(task) : NextResponse.json({ error: "Not found" }, { status: 404 });
    } catch (e) { return errorResponse(e); }
  }
  // Editing sends every editable field (the form always does), so a blank value clears the field. The lead's stage and score are not touched.
  if (resource === "customers") {
    const input = parseCustomerInput(body);
    if (!input) return NextResponse.json({ error: "Invalid customer" }, { status: 400 });
    try {
      const customer = await s.updateCustomer(id, input, { rejectDuplicates: true });
      return customer ? NextResponse.json(customer) : NextResponse.json({ error: "Not found" }, { status: 404 });
    } catch (e) { return errorResponse(e); }
  }
  if (resource === "retailers") {
    const input = parseRetailerInput(body);
    if (!input) return NextResponse.json({ error: "Invalid retailer" }, { status: 400 });
    try {
      const retailer = await s.updateRetailer(id, input);
      return retailer ? NextResponse.json(retailer) : NextResponse.json({ error: "Not found" }, { status: 404 });
    } catch (e) { return errorResponse(e); }
  }
  if (resource === "pipeline" || resource === "leads") {
    if (!isStage(body.stage)) return NextResponse.json({ error: "Invalid stage" }, { status: 400 });
    const lostReason = parseLostReason(body.lostReason);
    if (lostReason === undefined) return NextResponse.json({ error: "Invalid lost reason" }, { status: 400 });
    try {
      const deal = await s.moveDeal(id, body.stage, { lostReason });
      return deal ? NextResponse.json(deal) : NextResponse.json({ error: "Not found" }, { status: 404 });
    } catch (e) { return errorResponse(e); }
  }
  return NextResponse.json({ error: "Not found" }, { status: 404 });
}
