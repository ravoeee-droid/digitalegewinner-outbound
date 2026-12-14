import { Pool, type QueryResultRow } from "pg";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

let pool: Pool | undefined;
function db() {
  const url = process.env.CAREFORCE_DATABASE_URL ||
    (process.env.DB_CUTOVER === "1" ? process.env.NEW_DATABASE_URL : process.env.POSTGRES_URL || process.env.DATABASE_URL);
  if (!url) throw new Error("CareForce-Datenbank fehlt");
  return pool ??= new Pool({connectionString:url,max:2,connectionTimeoutMillis:12000,idleTimeoutMillis:10000});
}
async function query<T extends QueryResultRow>(sql:string, params:unknown[]) {
  const {rows} = await db().query<T>(sql,params);
  return rows;
}

const campaignId = "careforce-2027-persoenliche-wachstumsgespraeche";
const regions = ["Brandenburg", "Sachsen", "Sachsen-Anhalt", "Thüringen", "Mecklenburg-Vorpommern"];
const careforceCompanies = `select id from sales_companies where workspace='default'
  and (source='careforce_ost_research' or
    (metadata->>'state'=any($2::text[]) and
      (source ilike 'pflege%' or lower(industry) like '%pflege%' or lower(name) like '%pflege%')))`;

type Funnel = {
  total_leads: number; imported: number; raw_email: number; raw_phone: number;
  crm_email: number; crm_permission: number; care_eligible: number;
  east_eligible: number; evidence_companies: number; approved_copy: number;
};
type Campaign = {
  researched: number; usps: number; generated: number; average_score: number | null;
  ready: number; sent: number; replies: number; positive_replies: number;
  appointments: number; won: number; revenue: number; blocked: number;
};

async function loadDashboard() {
  const [funnel] = await query<Funnel>(`
    with care as (
      select l.id lead_id, c.id company_id, c.source, c.industry, c.name,
        c.metadata->>'state' state, ct.id contact_id, ct.email, l.do_not_contact,
        exists(select 1 from outbound_contact_permissions p
          where p.workspace=l.workspace and p.channel='email' and p.status='verified'
            and p.basis='explicit_consent' and p.revoked_at is null
            and (p.valid_from is null or p.valid_from<=now())
            and (p.valid_until is null or p.valid_until>now())
            and (p.contact_id=ct.id or (p.contact_id is null and p.company_id=c.id))) permitted,
        exists(select 1 from er_suppressions s
          where s.workspace=l.workspace and lower(s.email)=lower(ct.email)) legacy_suppressed,
        exists(select 1 from outbound_compliance_suppressions s
          where s.workspace=l.workspace and s.channel='email' and s.status='active'
            and (lower(s.identifier)=lower(ct.email) or s.contact_id=ct.id
              or s.company_id=c.id or s.lead_id=l.id)) compliance_suppressed
      from sales_leads l
      join sales_companies c on c.id=l.company_id and c.workspace=l.workspace
      left join sales_contacts ct on ct.id=l.contact_id and ct.workspace=l.workspace
      where l.workspace='default'
    ), eligible as (
      select *, permitted and coalesce(email,'')<>'' and not coalesce(do_not_contact,false)
        and not legacy_suppressed and not compliance_suppressed as can_contact
      from care
      where source ilike 'pflege%' or lower(industry) like '%pflege%' or lower(name) like '%pflege%'
    )
    select
      (select count(*)::int from care) total_leads,
      (select count(*)::int from care where source='careforce_ost_research') imported,
      (select count(*)::int from careforce_ost_research where nullif(trim(source_email),'') is not null) raw_email,
      (select count(*)::int from careforce_ost_research where nullif(trim(business_phone),'') is not null) raw_phone,
      (select count(distinct sc.company_id)::int from sales_contacts sc
        where sc.workspace='default' and coalesce(sc.email,'')<>''
          and sc.company_id in (select company_id from care where source='careforce_ost_research')) crm_email,
      (select count(*)::int from care where source='careforce_ost_research' and permitted) crm_permission,
      (select count(*)::int from eligible where can_contact) care_eligible,
      (select count(*)::int from eligible where can_contact and state=any($1::text[])) east_eligible,
      (select count(distinct company_id)::int from outbound_evidence_items where workspace='default' and company_id in (${careforceCompanies})) evidence_companies,
      (select count(*)::int from outbound_copy_candidates where workspace='default' and company_id in (${careforceCompanies}) and status='approved' and quality_score>=90) approved_copy
  `, [regions,regions]);

  const [campaign] = await query<Campaign>(`
    select
      (select count(distinct company_id)::int from outbound_research_runs where workspace='default' and company_id in (${careforceCompanies})) researched,
      (select count(distinct company_id)::int from outbound_evidence_items
        where workspace='default' and company_id in (${careforceCompanies}) and evidence_type in ('usp','differentiator')) usps,
      (select count(*)::int from outbound_copy_candidates where workspace='default' and company_id in (${careforceCompanies})) generated,
      (select round(avg(quality_score),1)::float from outbound_copy_candidates where workspace='default' and company_id in (${careforceCompanies})) average_score,
      (select count(*)::int from er_outbox where workspace='default' and campaign_id=$1 and status='queued') ready,
      (select count(*)::int from er_outbox where workspace='default' and campaign_id=$1 and status='sent') sent,
      (select count(distinct e.lead_id)::int from er_events e join er_outbox o on o.lead_id=e.lead_id and o.workspace=e.workspace
        where o.campaign_id=$1 and o.status='sent' and e.type in ('reply','positive_reply')) replies,
      (select count(distinct e.lead_id)::int from er_events e join er_outbox o on o.lead_id=e.lead_id and o.workspace=e.workspace
        where o.campaign_id=$1 and o.status='sent' and e.type='positive_reply') positive_replies,
      (select count(distinct e.lead_id)::int from er_events e join er_outbox o on o.lead_id=e.lead_id and o.workspace=e.workspace
        where o.campaign_id=$1 and o.status='sent' and e.type in ('appointment','appointment_attended')) appointments,
      (select count(distinct l.id)::int from sales_leads l join er_outbox o on o.lead_id=l.id and o.workspace=l.workspace
        where o.campaign_id=$1 and l.stage='Gewonnen') won,
      (select coalesce(sum(l.deal_value),0)::float from sales_leads l where l.stage='Gewonnen'
        and exists(select 1 from er_outbox o where o.workspace=l.workspace and o.lead_id=l.id and o.campaign_id=$1)) revenue,
      (select count(*)::int from er_outbox where workspace='default' and campaign_id=$1 and status in ('failed','suppressed','cancelled')) blocked
  `, [campaignId,regions]);

  return { funnel, campaign };
}

export default async function CareForceDashboard() {
  const { funnel, campaign } = await loadDashboard();
  const cards: Array<[string, number | string]> = [
    ["Recherchierte Unternehmen", campaign.researched], ["Identifizierte USPs", campaign.usps],
    ["Individuelle E-Mails", campaign.generated], ["Ø Qualitätsscore", campaign.average_score ?? "–"],
    ["Versandbereit", campaign.ready], ["Versendet", campaign.sent],
    ["Antworten", campaign.replies], ["Positive Antworten", campaign.positive_replies],
    ["Abschlüsse", campaign.won], ["Umsatz", `${campaign.revenue.toLocaleString("de-DE")} €`],
    ["Fehlgeschlagen / gesperrt", campaign.blocked],
  ];
  return <main style={{maxWidth:1120,margin:"0 auto",padding:"32px 20px",color:"#172b35",background:"#fff",borderRadius:16}}>
    <p style={{letterSpacing:2,textTransform:"uppercase",fontSize:12,color:"#647781"}}>Digitale Gewinner · Outbound</p>
    <h1>CareForce 2027 – Persönliche Wachstumsgespräche</h1>
    <p>Priorität: {regions.join(", ")}. Alle Zahlen stammen aus dem aktuellen CRM und Versandprotokoll.</p>
    <section style={{background:"#e9f6f1",padding:24,borderRadius:16,margin:"28px 0"}}>
      <div style={{fontSize:14}}>Wichtigste KPI</div>
      <strong style={{fontSize:48}}>{campaign.appointments}</strong>
      <div>Qualifizierte Gesprächstermine</div>
    </section>
    <h2>Kampagne</h2>
    <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fit,minmax(190px,1fr))",gap:12}}>
      {cards.map(([label,value])=><div key={label} style={{border:"1px solid #d9e2e6",borderRadius:12,padding:18}}>
        <div style={{fontSize:13,color:"#52656e"}}>{label}</div><strong style={{fontSize:28}}>{value}</strong>
      </div>)}
    </div>
    <h2 style={{marginTop:36}}>Daten- und Freigabefunnel</h2>
    <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fit,minmax(190px,1fr))",gap:12}}>
      {([
        ["CRM-Leads gesamt",funnel.total_leads], ["CareForce-Ost importiert",funnel.imported],
        ["Rohdaten mit E-Mail",funnel.raw_email], ["Rohdaten mit Telefon",funnel.raw_phone],
        ["Ost: Geschäftsadresse im CRM",funnel.crm_email], ["Ost: E-Mail-Freigabe",funnel.crm_permission],
        ["Pflege: grundsätzlich freigegeben",funnel.care_eligible], ["Davon in Prioritätsregionen",funnel.east_eligible],
        ["Firmen mit Evidenz",funnel.evidence_companies], ["Freigegebene Texte ab 90",funnel.approved_copy],
      ] as Array<[string,number]>).map(([label,value])=><div key={label} style={{border:"1px solid #d9e2e6",borderRadius:12,padding:18}}>
        <div style={{fontSize:13,color:"#52656e"}}>{label}</div><strong style={{fontSize:28}}>{value}</strong>
      </div>)}
    </div>
    <p style={{marginTop:28,color:"#52656e"}}>Eine E-Mail wird erst nach belegter Personalisierung, Qualitätsprüfung und erneuter Freigabeprüfung versandbereit.</p>
  </main>;
}

