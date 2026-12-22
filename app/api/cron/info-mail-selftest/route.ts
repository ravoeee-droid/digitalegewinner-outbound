import { sendAlertOnce } from "@/lib/alerts";
import { query } from "@/lib/db";
import { trackedEmailHtml, unsubscribeUrl } from "@/lib/email-tracking";
import { usableInfoMailboxes } from "@/lib/info-mail";
import { verifyMailbox } from "@/lib/mailbox-verification";
import { sendMail } from "@/lib/mailer";
import { infoMailCopy, resolveSlots, withSignatureLink } from "@/lib/outreach-copy";

export const runtime = "nodejs";
export const maxDuration = 300;

// Zeitlich begrenzter interner Test vor dem ersten Info-Mail-Tag: prüft die Postfach-Logins und
// schickt genau eine Info-Mail an das eigene Postfach. Es wird nie ein Lead angeschrieben.
const BATCH = "info-mail-selftest-2026-12-22";
const DAYS = new Set(["2026-12-22", "2026-12-23"]);
const OWNER_INBOX = "digitalegewinner@gmail.com";

export async function GET(request: Request) {
  const secret = process.env.CRON_SECRET;
  if (!secret || request.headers.get("authorization") !== `Bearer ${secret}`) return Response.json({ error: "Unauthorized" }, { status: 401 });
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Berlin", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
  if (!DAYS.has(today)) return Response.json({ ok: true, skipped: "expired" });

  const failures: string[] = [];
  let mailboxes = 0, loginOk = 0, testMail = "not_sent";
  try {
    const usable = await usableInfoMailboxes();
    mailboxes = usable.length;
    // Höchstens zwei Postfächer gleichzeitig, um den Mailserver nicht zu überlasten.
    const healthy = new Set<string>();
    for (let i = 0; i < usable.length; i += 2) {
      await Promise.all(usable.slice(i, i + 2).map(async (mailbox) => {
        try { await verifyMailbox(mailbox); healthy.add(mailbox.id); }
        catch (error) { failures.push(`${mailbox.email}: ${error instanceof Error ? error.message : "Prüfung fehlgeschlagen"}`); }
      }));
    }
    loginOk = healthy.size;

    // Vor dem Versand reservieren, damit auch ein doppelter Aufruf nur eine Mail auslöst.
    const [claimed] = await query<{ id: string }>(
      `insert into er_events(workspace,lead_id,type,meta)
       select 'default',null,'info_mail_selftest',jsonb_build_object('batch',$1::text)
       where not exists (select 1 from er_events where workspace='default' and type='info_mail_selftest' and meta->>'batch'=$1)
       returning id::text id`, [BATCH]);
    if (!claimed) testMail = "already_sent";
    else {
      try {
        // Dasselbe Postfach, das auch neue Info-Mails verschickt.
        const mailbox = usable[0];
        if (!mailbox) throw new Error("Kein aktives Postfach verfügbar.");
        const origin = (process.env.NEXT_PUBLIC_APP_URL || "").trim().replace(/\/+$/, "") || new URL(request.url).origin;
        const id = crypto.randomUUID(), lead = "selftest";
        const copy = infoMailCopy("pflege", "");
        const body = resolveSlots(withSignatureLink(copy.body));
        const optOut = unsubscribeUrl(origin, id, lead);
        await sendMail({
          ...mailbox, to: OWNER_INBOX, subject: copy.subject, text: `${body}\n\n--\nKein Interesse an weiteren Nachrichten? Hier abmelden: ${optOut}`,
          html: trackedEmailHtml(body, origin, id, lead, optOut),
          headers: { "List-Unsubscribe": `<${optOut}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" },
        });
        testMail = "sent";
      } catch (error) {
        await query("delete from er_events where id=$1::bigint", [claimed.id]);
        throw error;
      }
    }
  } catch (error) {
    failures.push(error instanceof Error ? error.message : "Unbekannter Fehler");
  }
  const result = { ok: failures.length === 0, mailboxes, loginOk, testMail, failures };
  console.log(`[info-mail-selftest] ${JSON.stringify(result)}`);
  if (failures.length) await sendAlertOnce(`${BATCH}:${today}`, `Info-Mail-Selbsttest: ${failures.join(" | ").slice(0, 900)}`).catch(() => null);
  return Response.json(result, { status: failures.length ? 500 : 200 });
}
