import { cookies } from "next/headers";
import { z } from "zod";
import { adminCookieName, sessionRole } from "@/lib/admin-auth";
import { query } from "@/lib/db";
import { queueRequestedInfoMail } from "@/lib/info-mail";
import { getRevenueSnapshot, updateRevenueOpportunity } from "@/lib/revenue-opportunities";

export const runtime = "nodejs";
export const maxDuration = 60;

const schema = z.object({
  opportunityId: z.string().min(3),
  email: z.string().trim().min(5).max(254),
  requestedByContact: z.literal(true),
});

// CRM: Info-Mail an einen Kontakt senden, der im Gespräch darum gebeten hat.
export async function POST(request: Request) {
  try {
    const role = sessionRole((await cookies()).get(adminCookieName())?.value);
    if (!role) return Response.json({ error: "Unauthorized" }, { status: 401 });
    const input = schema.parse(await request.json());
    const [opportunity] = await query<{ lead_id: string; notes: string }>(
      `select lead_id,notes from sales_opportunities where workspace='default' and id=$1`, [input.opportunityId]);
    if (!opportunity) return Response.json({ error: "Opportunity nicht gefunden." }, { status: 404 });
    const result = await queueRequestedInfoMail({
      leadId: opportunity.lead_id, email: input.email, note: opportunity.notes,
      actor: `crm:${role === "sales" ? "Mattias" : "Raphael"}`, source: "Telefonat (CRM)",
    });
    const snapshot = result.queued ? await updateRevenueOpportunity(input.opportunityId, { outcome: "Info versendet" }) : await getRevenueSnapshot();
    return Response.json({ ...result, snapshot });
  } catch (error) {
    const invalid = error instanceof z.ZodError
      ? error.issues[0]?.path[0] === "email" ? "Bitte eine gültige E-Mail-Adresse angeben."
        : error.issues[0]?.path[0] === "requestedByContact" ? "Bitte bestätigen, dass der Kontakt die Info-Mail angefragt hat."
        : "Ungültige Anfrage."
      : "";
    return Response.json({ error: invalid || (error instanceof Error ? error.message : "Info-Mail konnte nicht eingereiht werden.") }, { status: 400 });
  }
}
