"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { SignatureSlot } from "@/components/forms/signature-field";
import { StatusBadge } from "@/components/ui/status-badge";
import { registerAutosaveFlusher } from "@/lib/forms/flush-registry";
import { selectScreeningDoc, setReceiptRemaining } from "@/lib/workflow/receipt-store";
import { RECEIPT_FIELDS, RECEIPT_ROW_DOCS } from "@/lib/workflow/screening";
import type { ReceiptView } from "@/server/screening/receipt";
import { saveFieldAction } from "@/server/forms/actions";

type Choice = "YES" | "NO" | "NA";
const CHOICES: { value: Choice; label: string }[] = [
  { value: "YES", label: "Yes" },
  { value: "NO", label: "No" },
  { value: "NA", label: "N/A" },
];

/**
 * F-26 as a checklist on the Screening tab. The type of submission and the date received are
 * filled in from the workflow and the submission; each row answer saves as soon as it is picked.
 */
export function ReceiptForm({ receipt }: { receipt: ReceiptView }) {
  const router = useRouter();
  const revision = useRef(receipt.revision);
  const queue = useRef<Promise<"ok" | "failed">>(Promise.resolve("ok"));
  const [rows, setRows] = useState(receipt.rows);
  const [type, setType] = useState(receipt.submissionType ?? receipt.detectedType ?? "");
  const [other, setOther] = useState(receipt.submissionOther);
  const [remarks, setRemarks] = useState(receipt.remarks);
  const [date, setDate] = useState(receipt.receivedDate ?? receipt.receivedOn);
  const [changingType, setChangingType] = useState(false);
  const [saving, setSaving] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const signed = receipt.signatures.some((slot) => slot.status === "signed");

  const save = useCallback(
    (path: string, value: unknown) => {
      setSaving((count) => count + 1);
      const run = queue.current.then(async () => {
        const result = await saveFieldAction({ instanceId: receipt.instanceId, path, value, expectedRevision: revision.current });
        setSaving((count) => count - 1);
        if (result.ok) {
          revision.current = result.revision;
          setError(null);
          // A change after signing voids the signature; reload so the slot asks to sign again.
          if (result.signaturesVoided) router.refresh();
          return "ok" as const;
        }
        if ("changedBy" in result) {
          setError(`${result.changedBy?.name ?? "Someone else"} changed this form. It was reloaded; check your last answer.`);
          revision.current = result.revision;
          router.refresh();
        } else {
          setError("message" in result ? result.message : "That answer could not be saved.");
        }
        return "failed" as const;
      });
      queue.current = run;
      return run;
    },
    [receipt.instanceId, router],
  );

  useEffect(() => registerAutosaveFlusher(() => queue.current), []);
  useEffect(() => {
    if (receipt.revision > revision.current) revision.current = receipt.revision;
  }, [receipt.revision]);

  // Save what was worked out for the staff member the first time the copy is opened.
  const seeded = useRef(false);
  useEffect(() => {
    if (seeded.current) return;
    seeded.current = true;
    if (!receipt.submissionType && receipt.detectedType) void save(RECEIPT_FIELDS.submissionType, receipt.detectedType);
    if (!receipt.receivedDate) void save(RECEIPT_FIELDS.receivedDate, receipt.receivedOn);
  }, [receipt, save]);

  function pick(rowId: string, choice: Choice) {
    setRows((current) => current.map((row) => (row.id === rowId ? { ...row, choice, suggested: false } : row)));
    void save(`${RECEIPT_FIELDS.documents}.${rowId}.${RECEIPT_FIELDS.column}`, { choice, reason: choice === "NA" ? "Not applicable" : "" });
  }

  function confirmSuggestions() {
    const suggested = rows.filter((row) => row.suggested && row.choice);
    setRows((current) => current.map((row) => ({ ...row, suggested: false })));
    for (const row of suggested) {
      void save(`${RECEIPT_FIELDS.documents}.${row.id}.${RECEIPT_FIELDS.column}`, { choice: row.choice, reason: row.choice === "NA" ? "Not applicable" : "" });
    }
  }

  const answered = rows.filter((row) => row.choice).length;
  useEffect(() => setReceiptRemaining(rows.length - answered), [rows.length, answered]);
  useEffect(() => () => setReceiptRemaining(null), []);
  const suggestedCount = rows.filter((row) => row.suggested).length;
  const typeLabel = receipt.submissionTypes.find((option) => option.value === type)?.label ?? "Not set";
  const detected = type !== "" && type === receipt.detectedType;

  return (
    <section className="rec-card rec-stack rec-receipt" aria-labelledby="receipt-heading">
      <div className="rec-card__head">
        <h3 id="receipt-heading" className="subheading">
          <span className="code">F-26</span> Document Receipt Form
        </h3>
        <span className="caption rec-muted" role="status" aria-live="polite">
          {saving > 0 ? "Saving…" : error ? "" : "Saved"}
        </span>
      </div>
      {error ? (
        <p className="rec-alert" role="alert">
          {error}
        </p>
      ) : null}

      <div className="rec-receipt__meta">
        <div className="rec-stack rec-receipt__type">
          <span className="label">Type of submission</span>
          {changingType ? (
            <select
              className="rec-select"
              value={type}
              aria-label="Type of submission"
              onChange={(event) => {
                setType(event.target.value);
                setChangingType(false);
                void save(RECEIPT_FIELDS.submissionType, event.target.value);
              }}
            >
              {receipt.submissionTypes.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
          ) : (
            <div className="rec-inline">
              <span className="body">{typeLabel}</span>
              {detected ? <StatusBadge tone="info" label="Detected" /> : null}
              <button type="button" className="rec-link body-sm" onClick={() => setChangingType(true)}>
                Change
              </button>
            </div>
          )}
          {type === "OTHER" ? (
            <input
              className="rec-input"
              aria-label="Others, please specify"
              placeholder="Please specify"
              value={other}
              onChange={(event) => setOther(event.target.value)}
              onBlur={() => void save(RECEIPT_FIELDS.submissionOther, other)}
            />
          ) : null}
        </div>
        <label className="rec-field rec-receipt__date">
          <span className="label">Date received</span>
          <input
            className="rec-input"
            type="date"
            value={date}
            onChange={(event) => {
              setDate(event.target.value);
              if (event.target.value) void save(RECEIPT_FIELDS.receivedDate, event.target.value);
            }}
          />
          <span className="rec-field__help">The day the submission reached REC.</span>
        </label>
      </div>

      <div className="rec-stack">
        <div className="rec-card__head">
          <h4 className="label">Mandatory documents</h4>
          <span className="caption rec-muted">
            {answered} of {rows.length} answered
          </span>
        </div>
        {suggestedCount > 0 ? (
          <div className="rec-receipt__hint body-sm">
            <span>
              {suggestedCount} answer{suggestedCount === 1 ? " was" : "s were"} suggested from the uploads and signed forms. Check them against the files, then confirm.
            </span>
            <button type="button" className="rec-btn rec-btn--secondary" onClick={confirmSuggestions}>
              Confirm suggestions
            </button>
          </div>
        ) : null}
        <ol className="rec-receipt__list">
          {rows.map((row) => (
            <li key={row.id} className="rec-receipt__row" data-answer={row.choice ?? "none"}>
              <span className="rec-receipt__num code">{row.code}</span>
              <span className="rec-receipt__label body-sm">
                {row.label}
                {row.suggested ? <span className="caption rec-muted"> · suggested</span> : null}
                {RECEIPT_ROW_DOCS[row.id] ? (
                  <>
                    {" "}
                    <button
                      type="button"
                      className="rec-link rec-receipt__view caption"
                      aria-label={`View the document for item ${row.code}`}
                      onClick={() => selectScreeningDoc(RECEIPT_ROW_DOCS[row.id]!)}
                    >
                      View
                    </button>
                  </>
                ) : null}
              </span>
              <span className="rec-receipt__choices" role="radiogroup" aria-label={`Item ${row.code}`}>
                {CHOICES.map((option) => (
                  <button
                    key={option.value}
                    type="button"
                    role="radio"
                    aria-checked={row.choice === option.value}
                    data-value={option.value}
                    className="rec-receipt__choice"
                    onClick={() => pick(row.id, option.value)}
                  >
                    {option.label}
                  </button>
                ))}
              </span>
            </li>
          ))}
        </ol>
      </div>

      <label className="rec-field rec-field--wide">
        <span className="label">Remarks (optional)</span>
        <textarea
          className="rec-input"
          rows={2}
          value={remarks}
          onChange={(event) => setRemarks(event.target.value)}
          onBlur={() => {
            if (remarks !== receipt.remarks) void save(RECEIPT_FIELDS.remarks, remarks);
          }}
        />
      </label>

      <div className="rec-stack">
        <span className="label">Received by</span>
        {signed ? (
          <>
            <div className="rec-sign">
              {receipt.signatures.map((slot) => (
                <SignatureSlot key={slot.fieldPath} slot={slot} signing={null} />
              ))}
            </div>
            <p className="caption rec-muted">Changing an answer now voids the signature, and you sign again when you sign off.</p>
          </>
        ) : (
          <p className="body-sm rec-muted">
            {answered < rows.length
              ? `${rows.length - answered} item${rows.length - answered === 1 ? "" : "s"} left. You sign when you sign off below; the date is recorded for you.`
              : "Ready. You sign when you sign off below; the date is recorded for you."}
          </p>
        )}
      </div>
    </section>
  );
}
