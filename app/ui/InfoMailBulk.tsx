"use client";

import { useState } from "react";
import styles from "./CRMWorkspace.module.css";

export type InfoMailCandidate = { id: string; company: string; city: string; email: string };

/** Einmal prüfen, einmal bestätigen: Info-Mails an alle ausgewählten Kontakte, die telefonisch darum gebeten haben. */
export default function InfoMailBulk({ candidates, withoutEmail, viaReply, onClose, onDone }: {
  candidates: InfoMailCandidate[]; withoutEmail: number; viaReply: number; onClose: () => void; onDone: () => void;
}) {
  // Liste beim Öffnen einfrieren, damit eine Aktualisierung im Hintergrund die geprüfte Auswahl nicht verändert.
  const [rows] = useState(candidates);
  const [skipped, setSkipped] = useState<Set<string>>(new Set());
  const [progress, setProgress] = useState<number | null>(null);
  const [result, setResult] = useState<{ queued: number; already: number; failed: string[] } | null>(null);
  const chosen = rows.filter((row) => !skipped.has(row.id));
  const busy = progress !== null && !result;

  async function send() {
    if (!chosen.length || busy) return;
    const summary = { queued: 0, already: 0, failed: [] as string[] };
    setProgress(0);
    for (const [index, row] of chosen.entries()) {
      try {
        const response = await fetch("/api/info-mail", {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ opportunityId: row.id, email: row.email, requestedByContact: true }),
        });
        const json = await response.json();
        if (!response.ok) throw new Error(json.error || "Fehler");
        if (json.queued) summary.queued++; else summary.already++;
      } catch (error) {
        summary.failed.push(`${row.company}: ${error instanceof Error ? error.message : "Fehler"}`);
      }
      setProgress(index + 1);
    }
    setResult(summary);
    onDone();
  }

  return (
    <div className={styles.bulkBackdrop} role="presentation" onMouseDown={(e) => { if (e.target === e.currentTarget && !busy) onClose(); }}>
      <section className={styles.bulkPanel} role="dialog" aria-modal="true" aria-label="Info-Mails gesammelt senden">
        <h2>Info-Mails gesammelt senden</h2>
        {result ? (
          <>
            <p role="status"><strong>{result.queued} eingereiht.</strong> Versand Mo–Sa von 8:00 bis 17:30 Uhr.{result.already > 0 && ` ${result.already} waren schon eingereiht oder gesendet.`}</p>
            {result.failed.length > 0 && <div className={styles.error} role="alert">Nicht eingereiht:<ul>{result.failed.map((line) => <li key={line}>{line}</li>)}</ul></div>}
            <div className={styles.bulkActions}><button type="button" className={styles.bulkSend} onClick={onClose}>Fertig</button></div>
          </>
        ) : (
          <>
            <p>Entferne den Haken bei allen, die am Telefon nicht um Infos an diese Adresse gebeten haben. Die Anfrage wird je Kontakt als Nachweis gespeichert.</p>
            {(withoutEmail > 0 || viaReply > 0) && <p className={styles.muted}>Nicht dabei: {[withoutEmail > 0 && `${withoutEmail} ohne E-Mail-Adresse`, viaReply > 0 && `${viaReply} mit schriftlicher Anfrage (bitte persönlich antworten)`].filter(Boolean).join(", ")}.</p>}
            <div className={styles.bulkList}>
              {rows.map((row) => (
                <label key={row.id}>
                  <input type="checkbox" disabled={busy} checked={!skipped.has(row.id)} onChange={() => setSkipped((old) => { const next = new Set(old); if (!next.delete(row.id)) next.add(row.id); return next; })} />
                  <span><strong>{row.company}</strong><small>{[row.email, row.city].filter(Boolean).join(" · ")}</small></span>
                </label>
              ))}
            </div>
            <div className={styles.bulkActions}>
              <button type="button" disabled={busy} onClick={onClose}>Abbrechen</button>
              <button type="button" className={styles.bulkSend} disabled={busy || !chosen.length} onClick={() => void send()}>
                {busy ? `${progress} von ${chosen.length} eingereiht …` : `Alle ${chosen.length} haben darum gebeten – senden`}
              </button>
            </div>
          </>
        )}
      </section>
    </div>
  );
}
