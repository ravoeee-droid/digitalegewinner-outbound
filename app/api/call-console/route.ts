import { z } from "zod";
import { cookies } from "next/headers";
import { adminCookieName, sessionRole } from "@/lib/admin-auth";
import { buildDailyOutboundPlan, getOutboundEngineSnapshot } from "@/lib/outbound-engine";
import { query } from "@/lib/db";
import { addProductOpportunity, infoMailFollowUpIso, updateRevenueOpportunity } from "@/lib/revenue-opportunities";
import { queueRequestedInfoMail } from "@/lib/info-mail";
import { createComplianceSuppression } from "@/lib/outbound-compliance-engine";
import { createWebsiteProjectFromLead } from "@/lib/website-projects";
import { leadSegmentSql } from "@/lib/lead-segment";
import { buildCallSignals } from "@/lib/call-signals";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const outcomeSchema = z.object({
  id: z.string().min(3),
  outcome: z.enum(["not_reached", "callback", "pain", "appointment", "no_fit", "dnc", "website_requested", "info_mail"]),
  note: z.string().max(4000).optional().default(""),
  opener: z.enum(["A", "B", "C", "D"]).optional().default("D"),
  callbackPreset: z.enum(["30m", "afternoon", "time"]).optional(),
  callbackTime: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).optional(),
  // Nur gesetzt, wenn der Kontakt am Telefon ausdrücklich um die Mail gebeten hat.
  infoMail: z.object({ email: z.string().trim().min(5).max(254), requestedByContact: z.literal(true) }).optional(),
});

const postSchema = z.union([
  outcomeSchema,
  z.object({
    id: z.string().min(3),
    action: z.literal("extreme_hot"),
    value: z.boolean().optional().default(true),
  }),
]);


async function currentOwner() {
  const store = await cookies();
  const role = sessionRole(store.get(adminCookieName())?.value);
  return role === "sales" ? "Mattias" : "Raphael";
}

function ownerTasks(tasks: Array<{ channel: string; lead_id: string; payload: Record<string, unknown> }>, owner: string) {
  return tasks.filter((task) => task.channel === "call" && String(task.payload?.owner || "") === owner);
}

async function hydrateContacts<T extends { lead_id: string; payload: Record<string, unknown> }>(tasks: T[]) {
  const leadIds = [...new Set(tasks.map((task) => task.lead_id).filter(Boolean))];
  if (!leadIds.length) return tasks;
  const contacts = await query<{ lead_id: string; contact_name: string; contact_email: string; contact_phone: string; extreme_hot: boolean; segment: string }>(`
    select l.id lead_id,coalesce(ct.name,'') contact_name,coalesce(ct.email,'') contact_email,
           coalesce(ct.phone,'') contact_phone,coalesce(l.extreme_hot,false) extreme_hot, ${leadSegmentSql("c")} segment
    from sales_leads l
    join sales_companies c on c.id=l.company_id and c.workspace=l.workspace
    left join sales_contacts ct on ct.id=l.contact_id
    where l.id=any($1::text[])
  `, [leadIds]);
  const byLead = new Map(contacts.map((row) => [row.lead_id, row]));
  // Anreicherung des Oracle/GitHub-Workers; fehlt die Tabelle noch (Worker nie gelaufen), bleibt die Queue unverändert.
  const signalsByLead = new Map<string, Record<string, Record<string, unknown>>>();
  try {
    const enriched = await query<{ lead_id: string; source: string; data: Record<string, unknown> }>(
      `select l.id lead_id,e.source,e.data from sales_leads l join lead_enrichment e on e.company_id=l.company_id and e.status='ok' where l.id=any($1::text[])`, [leadIds]);
    for (const row of enriched) signalsByLead.set(row.lead_id, { ...(signalsByLead.get(row.lead_id) || {}), [row.source]: row.data });
  } catch { /* lead_enrichment existiert noch nicht */ }
  return tasks.filter((task) => byLead.get(task.lead_id)?.segment === "pflege").map((task) => {
    const contact = byLead.get(task.lead_id);
    if (!contact) return task;
    return {
      ...task,
      payload: {
        ...task.payload,
        contactName: String(task.payload?.contactName || contact.contact_name || ""),
        contactEmail: String(task.payload?.contactEmail || contact.contact_email || ""),
        contactPhone: String(task.payload?.contactPhone || contact.contact_phone || ""),
        extremeHot: contact.extreme_hot,
        signals: buildCallSignals(signalsByLead.get(task.lead_id) || {}),
      },
    };
  });
}

export async function GET() {
  try {
    const snapshot = await buildDailyOutboundPlan();
    const owner = await currentOwner();
    const tasks = await hydrateContacts(ownerTasks(snapshot.tasks, owner));
    return Response.json({ date: snapshot.date, channels: snapshot.channels, owner, tasks });
  } catch (error) {
    return Response.json({ error: error instanceof Error ? error.message : "Call Console konnte nicht geladen werden." }, { status: 500 });
  }
}

export async function POST(request: Request) {
  try {
    const input = postSchema.parse(await request.json());
    await buildDailyOutboundPlan();
    const taskRows = await query<{ lead_id: string; company_id: string }>(`select lead_id,company_id from sales_outbound_tasks where id=$1::text and channel='call' limit 1`, [input.id]);
    const task = taskRows[0];
    if (!task) return Response.json({ error: "Call-Task nicht gefunden." }, { status: 404 });

    if ("action" in input && input.action === "extreme_hot") {
      await query(`update sales_leads set extreme_hot=$2,updated_at=now() where id=$1`, [task.lead_id, input.value]);
      await query(
        `insert into sales_activities(workspace,lead_id,company_id,type,summary,meta)
         select workspace,id,company_id,'lead.extreme_hot',$2::text,jsonb_build_object('extremeHot',$3::boolean)
         from sales_leads where id=$1`,
        [task.lead_id, input.value ? "🔥 Extrem Hot markiert" : "Extrem Hot entfernt", input.value],
      );
      const snapshot = await getOutboundEngineSnapshot();
      const owner = await currentOwner();
      const tasks = await hydrateContacts(ownerTasks(snapshot.tasks, owner));
      return Response.json({ ok: true, owner, tasks, channels: snapshot.channels, extremeHot: input.value });
    }

    const outcomeInput = outcomeSchema.parse(input);
    const caller = await currentOwner();

    // Vor dem Speichern: schlägt das Einreihen fehl, bleibt der Lead mit Fehlermeldung in der Queue.
    const infoMail = outcomeInput.outcome === "info_mail" && outcomeInput.infoMail
      ? await queueRequestedInfoMail({ leadId: task.lead_id, email: outcomeInput.infoMail.email, note: outcomeInput.note, actor: `call-console:${caller}`, source: "Telefonat (Call Cockpit)" })
      : null;

    let callbackAt: string | null = null;
    if (outcomeInput.outcome === "callback") {
      const preset = outcomeInput.callbackPreset || "30m";
      const rows = await query<{ callback_at: string }>(`
        select case
          when $1='30m' then (now() + interval '30 minutes')
          when $1='afternoon' then (
            case
              when (((now() at time zone 'Europe/Berlin')::date + time '15:00') at time zone 'Europe/Berlin') > now()
                then (((now() at time zone 'Europe/Berlin')::date + time '15:00') at time zone 'Europe/Berlin')
              else ((((now() at time zone 'Europe/Berlin')::date + 1 + time '15:00')) at time zone 'Europe/Berlin')
            end
          )
          else (
            case
              when (((now() at time zone 'Europe/Berlin')::date + coalesce(nullif($2,'')::time,time '09:00')) at time zone 'Europe/Berlin') > now()
                then (((now() at time zone 'Europe/Berlin')::date + coalesce(nullif($2,'')::time,time '09:00')) at time zone 'Europe/Berlin')
              else ((((now() at time zone 'Europe/Berlin')::date + 1 + coalesce(nullif($2,'')::time,time '09:00'))) at time zone 'Europe/Berlin')
            end
          )
        end as callback_at
      `, [preset, outcomeInput.callbackTime || ""]);
      callbackAt = rows[0]?.callback_at || null;
    }

    await query(
      `update sales_outbound_tasks
       set status=$5,
           payload=payload || jsonb_build_object(
             'callOutcome',$2::text,
             'callNote',$3::text,
             'openerTest',$4::text,
             'callOutcomeAt',now()::text,
             'callbackAt',$6::text
           ),
           updated_at=now()
       where id=$1::text and channel='call'`,
      [input.id, outcomeInput.outcome, outcomeInput.note, outcomeInput.opener, outcomeInput.outcome === "callback" ? "callback" : "done", callbackAt || ""],
    );

    const dashboardOutcome =
      outcomeInput.outcome === "not_reached" ? "Nicht erreicht" :
      outcomeInput.outcome === "appointment" ? "Termin" :
      outcomeInput.outcome === "pain" || outcomeInput.outcome === "website_requested" ? "Interesse" :
      outcomeInput.outcome === "info_mail" ? "Info-Mail" :
      "Erreicht";

    await query(`
      insert into sales_activities(workspace,lead_id,company_id,type,summary,meta)
      select workspace,id,company_id,'revenue.outcome',$2::text,
             jsonb_build_object(
               'outcome',$3::text,
               'callOutcome',$4::text,
               'note',$5::text,
               'callbackAt',$6::text,
               'source','call-console'
             )
      from sales_leads where id=$1
    `, [
      task.lead_id,
      `Call · ${dashboardOutcome}`,
      dashboardOutcome,
      outcomeInput.outcome,
      outcomeInput.note,
      callbackAt || "",
    ]);

    await query(`
      insert into sales_activities(workspace,lead_id,company_id,type,summary,meta)
      select workspace,id,company_id,'call.outcome',$2::text,
             jsonb_build_object(
               'outcome',$3::text,
               'callOutcome',$4::text,
               'note',$5::text,
               'callbackAt',$6::text,
               'source','call-console',
               'taskId',$7::text
             )
      from sales_leads
      where id=$1
        and not exists (
          select 1 from sales_activities a
          where a.workspace=sales_leads.workspace
            and a.type='call.outcome'
            and a.meta->>'taskId'=$7::text
        )
    `, [
      task.lead_id,
      `Call · ${dashboardOutcome}`,
      dashboardOutcome,
      outcomeInput.outcome,
      outcomeInput.note,
      callbackAt || "",
      input.id,
    ]);

    await query(`
      update sales_leads
      set last_contact_at=now(),last_outcome=$2,updated_at=now(),
          stage=case when $2='appointment' then 'Termin' when $2 in ('pain','website_requested') and stage in ('Neu','Research','Bereit','Kontaktiert') then 'Engaged' else stage end,
          probability=case when $2='appointment' then greatest(probability,55) when $2 in ('pain','website_requested') then greatest(probability,35) else probability end,
          next_action=case when $2='appointment' then 'Termin vorbereiten' when $2='info_mail' then 'Info-Mail senden' when $3::text<>'' then 'Rückruf' else next_action end,
          next_action_at=case when $2='info_mail' then now() when $3::text<>'' then $3::timestamptz else next_action_at end
      where id=$1
    `, [task.lead_id, outcomeInput.outcome, callbackAt || ""]);

    if (infoMail) {
      await query(`update sales_leads set next_action='Info-Mail besprechen und Termin vereinbaren',next_action_at=$2 where id=$1`, [task.lead_id, infoMailFollowUpIso()]);
    }

    // „Nicht kontaktieren“ sperrt den Betrieb für Anrufe und E-Mails, nicht nur diese eine Aufgabe.
    if (outcomeInput.outcome === "dnc") {
      const [contact] = await query<{ email: string }>(`select coalesce(ct.email,'') email from sales_leads l join sales_contacts ct on ct.id=l.contact_id where l.id=$1`, [task.lead_id]);
      await query(`update sales_leads set do_not_contact=true,next_action='',next_action_at=null,updated_at=now() where id=$1`, [task.lead_id]);
      await query(`update er_outbox set status='suppressed',error='Kontaktsperre aus Telefonat' where workspace='default' and lead_id=$1 and status in ('queued','draft')`, [task.lead_id]);
      if (z.string().email().safeParse(contact?.email.trim()).success) {
        await createComplianceSuppression({ email: contact.email.trim(), reason: "do_not_contact", source: "Telefonat (Call Cockpit)", evidenceSummary: outcomeInput.note, leadId: task.lead_id, actorId: `call-console:${caller}` });
      }
    }

    let websiteProject = null;
    let integrationWarning = "";
    if (outcomeInput.outcome === "website_requested") {
      try {
        await addProductOpportunity(task.lead_id, "website");
        const opportunityRows = await query<{ id: string }>(`select id from sales_opportunities where workspace='default' and lead_id=$1 and product_key='website' order by case when status='open' then 0 else 1 end,updated_at desc limit 1`, [task.lead_id]);
        const opportunity = opportunityRows[0];
        if (opportunity) {
          await updateRevenueOpportunity(opportunity.id, { outcome: "Interesse", nextAction: "Website-Entwurf erstellen und Preview vorbereiten", notes: outcomeInput.note || undefined });
        }
        websiteProject = await createWebsiteProjectFromLead(task.lead_id, "default", "rapid-call");
      } catch (integrationError) {
        integrationWarning = integrationError instanceof Error ? integrationError.message : "Website-Projekt konnte nicht automatisch verknüpft werden.";
      }
    }

    const snapshot = await getOutboundEngineSnapshot();
    const owner = await currentOwner();
    const tasks = await hydrateContacts(ownerTasks(snapshot.tasks, owner));
    return Response.json({ ok: true, owner, tasks, channels: snapshot.channels, websiteProject, integrationWarning, infoMail });
  } catch (error) {
    return Response.json({ error: error instanceof Error ? error.message : "Call-Ergebnis konnte nicht gespeichert werden." }, { status: 400 });
  }
}
