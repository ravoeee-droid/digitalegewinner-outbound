import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { Pool } from "pg";
import { adminCookieName, sessionRole } from "@/lib/admin-auth";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
const states: Record<string,string> = {BRANDENBURG:"Brandenburg",SACHSEN:"Sachsen",SACHSEN_ANHALT:"Sachsen-Anhalt",THUERINGEN:"Thüringen",MECKLENBURG_VORPOMMERN:"Mecklenburg-Vorpommern"};
const statuses: Record<string,string> = {offen:"Offen",geprueft:"Manuell geprüft",zurueckgestellt:"Wiedervorlage",ausgeschlossen:"Ausgeschlossen",importiert:"Import dokumentiert"};
let pool: Pool | undefined;
function db(){
 const url=process.env.CAREFORCE_DATABASE_URL || (process.env.DB_CUTOVER==="1"?process.env.NEW_DATABASE_URL:process.env.POSTGRES_URL || process.env.DATABASE_URL);
 if(!url)throw new Error("CareForce-Datenbank fehlt");
 return pool ??= new Pool({connectionString:url,max:2,connectionTimeoutMillis:12000,idleTimeoutMillis:10000});
}
async function authorize(){
 const jar=await cookies();
 if(sessionRole(jar.get(adminCookieName())?.value)!=="admin")redirect("/login");
}
async function save(form:FormData){
 "use server";
 await authorize();
 const id=String(form.get("id")||"");
 const status=String(form.get("status")||"offen");
 const note=String(form.get("note")||"").slice(0,3000);
 const date=String(form.get("followup")||"");
 if(!/^\d+$/.test(id)||!["offen","geprueft","zurueckgestellt","ausgeschlossen"].includes(status)|| (date&&!/^\d{4}-\d{2}-\d{2}$/.test(date)))return;
 await db().query("insert into careforce_ost_review_workflow(research_id,status,note,followup_date) select id,$2,$3,nullif($4,'')::date from careforce_ost_review_candidates where id=$1::bigint on conflict(research_id) do update set status=excluded.status,note=excluded.note,followup_date=excluded.followup_date,updated_at=now()",[id,status,note,date]);
 revalidatePath("/pflege/ost");
}
function link(value:unknown){try{const u=new URL(String(value));return ["https:","http:"].includes(u.protocol)?u.href:undefined;}catch{return undefined;}}
function csv(v:unknown){let s=String(v??"");if(/^[=+\-@\t\r]/.test(s))s="'"+s;return '"'+s.replace(/"/g,'""')+'"';}
export default async function CareForceOst({searchParams}:{searchParams:Promise<{state?:string;status?:string;scope?:string}>}){
 await authorize();
 const params=await searchParams;
 const state=params.state && states[params.state]?params.state:"";
 const status=params.status && statuses[params.status]?params.status:"";
 const daily=params.scope!=="all"&&!state;
 const visible = "r.company_name !~* '(ASB |AMARITA|Ambulantis|Albert Schweitzer)' and coalesce(r.website,'') !~* '(korian|lobetal|havelland-kliniken|marchia|taetige-gemeinschaft)' and not ('firmensitz-berlin'=any(r.tags))";
 const style={padding:"20px",border:"1px solid #94a3b855",borderRadius:16};
 let rows:any[]=[];
 let totals:any[]=[];
 try{
  const q=await db().query("select r.id::text,r.company_name,r.city,r.state,r.managing_director,r.business_phone,r.website,r.imprint_url,r.job_title,r.job_source_url,r.review_category,r.tags,r.quality_ready,coalesce(w.status,'offen') as status,w.note,w.followup_date::text from "+(daily?"careforce_ost_daily_review_100":"careforce_ost_review_candidates")+" r left join careforce_ost_review_workflow w on w.research_id=r.id where ($1='' or r.state=$1) and ($2='' or coalesce(w.status,'offen')=$2) and "+visible+" order by (coalesce(w.status,'offen')='offen') desc,(r.review_category='datenbankfreigabe') desc,(nullif(r.job_source_url,'') is not null) desc,r.quality_ready desc,r.phone_verified desc,r.identity_verified desc,r.id limit 1000",[state,status]);
  rows=q.rows;
  totals=(await db().query("select state,count(*)::int as count from careforce_ost_review_candidates r where "+visible+" group by state")).rows;
 }catch{return <section style={style}><h1>CareForce Ost</h1><p>Die Recherche-Datenbank ist aktuell nicht erreichbar. Keine Daten exportiert.</p></section>;}
 const exportable=rows.filter(r=>r.review_category==="datenbankfreigabe"&&r.status==="geprueft");
 const seen=new Set<string>();
 const csvRows=exportable.filter(r=>{const k=String(r.business_phone).replace(/[^0-9]/g,"").replace(/^0049/,"49").replace(/^0/,"49");if(!k||seen.has(k))return false;seen.add(k);return true;});
 const data=[["Name","Company","Phone","Website","City","Tag"],...csvRows.map(r=>[r.managing_director,r.company_name,r.business_phone,r.website,r.city,new Intl.DateTimeFormat("sv-SE",{timeZone:"Europe/Berlin",year:"numeric",month:"2-digit",day:"2-digit"}).format(new Date())])].map(a=>a.map(csv).join(",")).join("\r\n");
 return <main className="careforce-ost" style={{display:"grid",gap:20,padding:20}}>
 <style>{`
 .careforce-ost{color:#edf6f1;color-scheme:dark;min-width:0}
 .careforce-ost section,.careforce-ost article,.careforce-ost header{min-width:0}
 .careforce-ost header,.careforce-ost article,.careforce-ost section:has(>form){background:#101a16}
 .careforce-ost a,.careforce-ost a:visited{color:#9de8bc;text-underline-offset:3px}
 .careforce-ost .regions,.careforce-ost .scopes{display:flex;flex-wrap:wrap;gap:8px}
 .careforce-ost .regions a,.careforce-ost .scopes a{display:inline-flex;gap:8px;align-items:center;border:1px solid #486255;border-radius:8px;padding:8px 12px;text-decoration:none;color:#d9e9df}
 .careforce-ost a[aria-current=page],.careforce-ost .regions a:hover,.careforce-ost .scopes a:hover{background:#244d37;color:white;border-color:#73c99a}
 .careforce-ost select,.careforce-ost input,.careforce-ost button{font:inherit;border:1px solid #52695b;border-radius:6px;padding:7px 10px;background:#14231b;color:#f1f7f3;max-width:100%;box-sizing:border-box}
 .careforce-ost button{background:#b5edc9;color:#102619;font-weight:650;cursor:pointer}
 .careforce-ost form{align-items:center}
 .careforce-ost :focus-visible{outline:2px solid #a1efc2;outline-offset:3px}
 .careforce-ost details{overflow-wrap:anywhere}
 `}</style>
 <header style={style}><h1>CareForce Ost</h1><p>Prüfkandidaten je Bundesland im Gesamtbestand</p>
 <nav className="regions" aria-label="Bundesland">{Object.entries(states).map(([key,label])=><a key={key} aria-current={state===key?"page":undefined} href={"/pflege/ost?state="+key}>{label} <strong>{totals.find(r=>r.state===key)?.count??0}</strong></a>)}</nav></header>
 <section style={style}><form style={{display:"flex",gap:12,flexWrap:"wrap"}}><input type="hidden" name="scope" value={daily?"daily":"all"}/><label>Region <select name="state" defaultValue={state}><option value="">Alle fünf Bundesländer</option>{Object.entries(states).map(([k,v])=><option key={k} value={k}>{v}</option>)}</select></label><label>Bearbeitung <select name="status" defaultValue={status}><option value="">Alle</option>{Object.entries(statuses).map(([k,v])=><option key={k} value={k}>{v}</option>)}</select></label><button type="submit">Filtern</button><a href="/pflege/ost">Zurücksetzen</a></form>
 <nav className="scopes" aria-label="Listenansicht" style={{marginTop:16}}><a aria-current={daily?"page":undefined} href="/pflege/ost">Tagesauswahl</a><a aria-current={!daily&&!state?"page":undefined} href="/pflege/ost?scope=all">Gesamtbestand</a></nav><h2>{state ? states[state] : daily ? "Tagesauswahl" : "Gesamtbestand"}{status ? " · "+statuses[status] : ""}</h2><p><strong>{rows.length}</strong> Kandidaten in dieser Ansicht · <strong>{rows.filter(r=>r.review_category==="datenbankfreigabe").length}</strong> Datenbankfreigaben · <strong>{csvRows.length}</strong> manuell geprüfte Exportkandidaten</p>
 {csvRows.length>0?<a download="careforce-ost-pruefexport.csv" href={"data:text/csv;charset=utf-8,"+encodeURIComponent("\uFEFF"+data)}>CSV-Prüfexport herunterladen</a>:<p>Für den CSV-Export einen Kandidaten mit DB-Freigabe öffnen, „Manuell geprüft“ auswählen und speichern.</p>}
 <p><small>CSV ist ein Prüfexport, kein bestätigter CloudTalk-Import. Vor Übertragung bestehende Kontakte, Sperren und Feldzuordnung abgleichen.</small></p><a href="https://dashboard.cloudtalk.io/menu/dialer/campaigns/details/380977/details" target="_blank" rel="noreferrer">CloudTalk Brandenburg öffnen</a></section>
 <section style={{display:"grid",gap:12}}>{rows.length===0 && <p>Keine Kandidaten für diese Filter.</p>}{rows.map(r=><article key={r.id} style={style}><div style={{display:"flex",justifyContent:"space-between",gap:12,flexWrap:"wrap"}}><div><small>#{r.id} · {states[r.state]||r.state} · {r.city||"Ort offen"}</small><h2 style={{margin:"6px 0"}}>{r.company_name}</h2></div><strong>{r.review_category==="datenbankfreigabe"?"DB-Freigabe":"Prüfung erforderlich"}</strong></div>
 <p>{r.managing_director||"Entscheider offen"} · {r.business_phone||"Telefon offen"}</p>
 <div style={{display:"flex",gap:16,flexWrap:"wrap"}}>{[["Website",r.website],["Impressum",r.imprint_url],["Stellenquelle",r.job_source_url]].map(([label,url])=>link(url)?<a key={label} href={link(url)} target="_blank" rel="noreferrer">{label}</a>:<span key={label}>{label}: offen</span>)}</div><p>{r.job_title||"Personalbedarf nicht belegt"}</p><details><summary>Quellen- und Prüfvermerke</summary><p>{(r.tags||[]).join(" · ")}</p></details>
 <form action={save} style={{display:"flex",gap:12,alignItems:"end",flexWrap:"wrap",marginTop:12}}><input type="hidden" name="id" value={r.id}/><label>Status <select name="status" defaultValue={r.status==="importiert"?"geprueft":r.status}>{Object.entries(statuses).filter(([k])=>k!=="importiert").map(([k,v])=><option value={k} key={k}>{v}</option>)}</select></label><label>Wiedervorlage <input name="followup" type="date" defaultValue={r.followup_date||""}/></label><label style={{flex:"1 1 240px"}}>Notiz / konkreter Website-Mangel <input name="note" defaultValue={r.note||""} maxLength={3000} style={{width:"100%"}}/></label><button type="submit">Speichern</button></form>
 </article>)}</section></main>;
}
