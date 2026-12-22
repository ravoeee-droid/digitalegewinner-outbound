import { query, readStateFields } from "@/lib/db";
import { DG_MAILBOX_EMAILS } from "@/lib/dg-mailboxes";
import { leadSegmentSql } from "@/lib/lead-segment";
import { loadMailboxCredentials } from "@/lib/mailbox-credentials";
import { decidePermissionReview, requestPermissionReview } from "@/lib/outbound-compliance-engine";
import { evaluateEmailSendCompliance } from "@/lib/outbound-compliance-runtime";
import { infoMailCopy } from "@/lib/outreach-copy";

// Info-Mail, um die ein Kontakt im Gespräch ausdrücklich gebeten hat. Der Versand läuft über er_outbox
// und damit durch dieselben Prüfungen (Sperrliste, Berechtigung, Postfachlimit) wie jede andere Mail.
export const INFO_MAIL_CAMPAIGN = "info-request-v1";
const EMAIL = /^[^\s@,<>%]+@[^\s@,<>%]+\.[^\s@,<>%]+$/;

type LeadRow = {
  company_id: string; contact_id: string | null; do_not_contact: boolean;
  contact_name: string; contact_email: string; segment: string;
};

/** Aktive DG-Postfächer in fester Reihenfolge. */
export async function usableInfoMailboxes() {
  const [credentials, state] = await Promise.all([loadMailboxCredentials(), readStateFields(["mailboxes"])]);
  const settings = (state?.payload as { mailboxes?: Array<{ email?: string; enabled?: boolean }> } | undefined)?.mailboxes || [];
  const disabled = new Set(settings.filter((m) => m.enabled === false).map((m) => m.email?.toLowerCase()));
  return DG_MAILBOX_EMAILS
    .map((email) => credentials.find((c) => c.provider === "smtp" && c.email?.toLowerCase() === email))
    .filter((c) => c !== undefined)
    .filter((c) => !disabled.has(c.email?.toLowerCase()));
}

async function pickMailbox(leadId: string) {
  const usable = await usableInfoMailboxes();
  if (!usable.length) throw new Error("Kein aktives Postfach für die Info-Mail verfügbar.");
  // Wurde der Betrieb schon angeschrieben, bleibt der Absender gleich.
  const [previous] = await query<{ mailbox_id: string }>(
    `select mailbox_id from er_outbox where workspace='default' and lead_id=$1 and status='sent' order by sent_at desc limit 1`, [leadId]);
  const same = usable.find((c) => c.id === previous?.mailbox_id);
  if (same) return same.id;
  // Sonst das Postfach mit den wenigsten offenen und heutigen Mails, damit sich viele Info-Mails verteilen.
  const load = new Map((await query<{ mailbox_id: string; n: number }>(
    `select mailbox_id,count(*)::int n from er_outbox where workspace='default' and mailbox_id=any($1::text[])
       and (status in ('queued','sending') or (status='sent' and sent_at>=date_trunc('day',now() at time zone 'Europe/Berlin') at time zone 'Europe/Berlin'))
     group by mailbox_id`, [usable.map((c) => c.id)])).map((row) => [row.mailbox_id, row.n]));
  return usable.reduce((best, c) => (load.get(c.id) || 0) < (load.get(best.id) || 0) ? c : best).id;
}

/**
 * Dokumentiert die mündliche Anfrage als Berechtigung und reiht genau eine Info-Mail ein.
 * Nur aufrufen, wenn ein angemeldeter Mensch bestätigt hat, dass der Kontakt darum gebeten hat.
 */
export async function queueRequestedInfoMail(input: { leadId: string; email: string; note?: string; actor: string; source: string }) {
  const email = input.email.trim().toLowerCase();
  if (!EMAIL.test(email)) throw new Error("Bitte eine gültige E-Mail-Adresse eintragen.");

  const [lead] = await query<LeadRow>(
    `select l.company_id,l.contact_id,coalesce(l.do_not_contact,false) do_not_contact,
            coalesce(ct.name,'') contact_name,coalesce(ct.email,'') contact_email,${leadSegmentSql("c")} segment
     from sales_leads l
     join sales_companies c on c.id=l.company_id and c.workspace=l.workspace
     left join sales_contacts ct on ct.id=l.contact_id and ct.workspace=l.workspace
     where l.workspace='default' and l.id=$1`, [input.leadId]);
  if (!lead) throw new Error("Lead nicht gefunden.");
  if (lead.segment !== "pflege" && lead.segment !== "pv") throw new Error("Branche des Betriebs ist unklar – Info-Mail bitte manuell senden.");

  const before = await evaluateEmailSendCompliance(input.leadId, email);
  if (before.suppressed || before.doNotContact) throw new Error("Kontakt ist gesperrt oder abgemeldet – es wird keine Info-Mail gesendet.");

  // Je Adresse nur eine Info-Mail, auch wenn mehrere Betriebe dieselbe Adresse nutzen.
  const [existing] = await query<{ id: string }>(
    `select id::text id from er_outbox where workspace='default' and campaign_id=$1 and lower(recipient)=$2
       and (status in ('queued','sending') or (status='sent' and sent_at>now()-interval '14 days')) limit 1`,
    [INFO_MAIL_CAMPAIGN, email]);
  if (existing) return { queued: false, alreadyQueued: true };

  const mailboxId = await pickMailbox(input.leadId);

  let contactId = lead.contact_id;
  if (!contactId) {
    contactId = crypto.randomUUID();
    await query(`insert into sales_contacts(id,workspace,company_id,email,is_primary,source) values($1,'default',$2,$3,true,'phone-call')`, [contactId, lead.company_id, email]);
    await query(`update sales_leads set contact_id=$2,updated_at=now() where workspace='default' and id=$1`, [input.leadId, contactId]);
  } else if (lead.contact_email.trim().toLowerCase() !== email) {
    await query(`update sales_contacts set email=$2,updated_at=now() where workspace='default' and id=$1`, [contactId, email]);
  }

  if (!before.decision.allowed || !lead.contact_id) {
    const review = await requestPermissionReview({
      contactId, companyId: lead.company_id, channel: "email", jurisdiction: "DE", basis: "inbound_request", source: input.source,
      evidenceSummary: [
        `Kontakt hat im Telefongespräch um Informationen per E-Mail an ${email} gebeten.`,
        `Bestätigt von ${input.actor}.`,
        input.note?.trim() ? `Gesprächsnotiz: ${input.note.trim().slice(0, 3000)}` : "",
      ].filter(Boolean).join(" "),
    }, input.actor);
    await decidePermissionReview({ reviewId: review.id, decision: "approved", reason: "Telefonische Anfrage durch den Gesprächsführenden bestätigt." }, input.actor);
  }
  const { decision } = await evaluateEmailSendCompliance(input.leadId, email);
  if (!decision.allowed) throw new Error(`Info-Mail nicht freigegeben: ${decision.reason}`);

  // Die Anfrage gilt der Info-Mail, nicht der Kaltakquise-Serie: vorbereitete Entwürfe dürfen dadurch nicht freigeschaltet werden.
  await query(
    `update er_outbox set status='stopped',error='Durch angefragte Info-Mail ersetzt'
     where workspace='default' and lead_id=$1 and campaign_id<>$2 and status in ('draft','queued')`, [input.leadId, INFO_MAIL_CAMPAIGN]);

  const copy = infoMailCopy(lead.segment, lead.contact_name);
  await query(
    `insert into er_outbox(id,workspace,campaign_id,lead_id,mailbox_id,recipient,subject,body,variant,status,scheduled_at)
     values(gen_random_uuid(),'default',$1,$2,$3,$4,$5,$6,'INFO','queued',now())`,
    [INFO_MAIL_CAMPAIGN, input.leadId, mailboxId, email, copy.subject, copy.body]);
  return { queued: true, alreadyQueued: false };
}
