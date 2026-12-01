"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { DocumentFrame, DocumentViewer, type DocumentViewerDoc } from "@/components/docs/document-viewer";
import { fetchGeneratedDocument } from "@/components/docs/document-open";
import { Button } from "@/components/ui/button";
import { SIGNED_URL_REFRESH_MS, viewerKindFor } from "@/lib/docs/viewer";
import { useScreeningDoc } from "@/lib/workflow/receipt-store";
import type { ScreeningDoc } from "@/server/screening/receipt";
import { downloadFileAction } from "@/server/protocols/actions";

type Loaded = { doc: DocumentViewerDoc; blob: boolean };

/**
 * The files and forms of the submission, shown beside the F-26 checklist. A checklist row opens
 * its document here; forms are printed to PDF the first time they are opened.
 */
export function ScreeningViewer({ protocolId, docs }: { protocolId: string; docs: ScreeningDoc[] }) {
  const firstKey = docs[0]?.keys[0] ?? "";
  const [current, setCurrent] = useState(firstKey);
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [loading, setLoading] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [full, setFull] = useState(false);
  const [missing, setMissing] = useState<string | null>(null);
  const cache = useRef(new Map<string, Loaded>());
  const asideRef = useRef<HTMLElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const picked = useScreeningDoc();
  const doc = docs.find((item) => item.keys.includes(current)) ?? null;

  // A checklist row asks for a document: show it, or say it was not submitted.
  useEffect(() => {
    if (!picked) return;
    const match = docs.find((item) => item.keys.includes(picked.key));
    if (match) {
      setCurrent(match.keys[0]!);
      setMissing(null);
    } else {
      setMissing(picked.key.startsWith("form:") ? `${picked.key.slice(5)} is not on this version.` : "That file was not uploaded.");
    }
    if (window.matchMedia("(max-width: 1023px)").matches) asideRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
  }, [picked, docs]);

  const fetchDoc = useCallback(
    async (item: ScreeningDoc): Promise<Loaded | null> => {
      if (item.source.type === "file") {
        const result = await downloadFileAction({ fileId: item.source.fileId, protocolId });
        if (!result.ok) {
          setMessage(result.message);
          return null;
        }
        if (result.warning) setMessage(result.warning);
        return {
          doc: { url: result.url, downloadUrl: result.downloadUrl, fileName: result.fileName, mime: result.mime, protocolCode: result.protocolCode },
          blob: false,
        };
      }
      const result = await fetchGeneratedDocument(`/api/forms/${item.source.instanceId}/document?format=pdf&disposition=inline`, `${item.label}.pdf`);
      if (!result.ok) {
        setMessage(result.message);
        return null;
      }
      return { doc: result.doc, blob: true };
    },
    [protocolId],
  );

  useEffect(() => {
    if (!doc) return;
    const key = doc.keys[0]!;
    const hit = cache.current.get(key);
    setMessage(null);
    if (hit) {
      setLoaded(hit);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setLoaded(null);
    void fetchDoc(doc).then((next) => {
      if (next) cache.current.set(key, next);
      if (cancelled) return;
      setLoaded(next);
      setLoading(false);
    });
    return () => {
      cancelled = true;
    };
  }, [doc, fetchDoc]);

  // Storage links expire; refresh the open file's link before they do. Printed forms are blobs.
  const refresh = useCallback(async () => {
    if (!doc || doc.source.type !== "file") return null;
    const next = await fetchDoc(doc);
    if (!next) return null;
    cache.current.set(doc.keys[0]!, next);
    setLoaded(next);
    return next.doc.url;
  }, [doc, fetchDoc]);

  useEffect(() => {
    if (!doc || doc.source.type !== "file") return;
    const timer = window.setInterval(() => void refresh(), SIGNED_URL_REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [doc, refresh]);

  useEffect(() => {
    const blobs = cache.current;
    return () => {
      for (const item of blobs.values()) if (item.blob) URL.revokeObjectURL(item.doc.url);
    };
  }, []);

  if (docs.length === 0) {
    return (
      <aside className="rec-card rec-screen-viewer" aria-label="Documents">
        <p className="body-sm">No files or forms were submitted with this version.</p>
      </aside>
    );
  }

  const groups = (["Files", "Forms"] as const).map((group) => ({ group, items: docs.filter((item) => item.group === group) }));
  const kind = loaded ? viewerKindFor(loaded.doc.mime, loaded.doc.fileName) : "pdf";

  return (
    <aside ref={asideRef} className="rec-card rec-stack rec-screen-viewer" aria-label="Documents">
      <div className="rec-screen-viewer__bar">
        <label className="rec-field rec-screen-viewer__pick">
          <span className="label">Viewing</span>
          <select
            className="rec-select"
            value={doc?.keys[0] ?? ""}
            onChange={(event) => {
              setCurrent(event.target.value);
              setMissing(null);
            }}
          >
            {groups.map(({ group, items }) =>
              items.length > 0 ? (
                <optgroup key={group} label={group}>
                  {items.map((item) => (
                    <option key={item.keys[0]} value={item.keys[0]}>
                      {item.label} · {item.detail}
                    </option>
                  ))}
                </optgroup>
              ) : null,
            )}
          </select>
        </label>
        <Button ref={triggerRef} type="button" variant="secondary" onClick={() => setFull(true)} disabled={!loaded}>
          Full screen
        </Button>
      </div>
      {missing ? (
        <p className="rec-screening__missing body-sm" role="status">
          {missing}
        </p>
      ) : null}
      {message ? (
        <p className="rec-alert" role="alert">
          {message}
        </p>
      ) : null}
      {loading ? (
        <p className="body-sm rec-muted" role="status">
          {doc?.source.type === "form" ? "Preparing the form as a PDF…" : "Opening the file…"}
        </p>
      ) : null}
      {!loading && loaded ? (
        <DocumentFrame
          url={loaded.doc.url}
          downloadUrl={loaded.doc.downloadUrl}
          fileName={loaded.doc.fileName}
          mime={loaded.doc.mime}
          kind={kind}
          className="rec-screen-viewer__frame"
        />
      ) : null}
      <DocumentViewer
        open={full && loaded != null}
        doc={loaded?.doc ?? null}
        onClose={() => setFull(false)}
        onRefreshUrl={doc?.source.type === "file" ? refresh : undefined}
        returnFocusRef={triggerRef}
      />
    </aside>
  );
}
