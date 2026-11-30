import { useEffect, useState } from "react";
import { TERMINAL_STATUSES, getBatch } from "../api.js";
import ResultsGallery from "./ResultsGallery.jsx";
import StatusBadge from "./StatusBadge.jsx";

const POLL_MS = 1000;
const MAX_BACKOFF_MS = 8000;

const STATUS_ORDER = ["done", "processing", "queued", "failed", "upload_missing", "awaiting_upload"];
const STATUS_LABEL = {
  done: "done",
  processing: "processing",
  queued: "queued",
  failed: "failed",
  upload_missing: "upload missing",
  awaiting_upload: "awaiting upload",
};

function usePolledBatch(batchId) {
  const [batch, setBatch] = useState(null);
  const [error, setError] = useState(null); // { message, fatal }

  useEffect(() => {
    let cancelled = false;
    let timer;
    let delay = POLL_MS;

    async function poll() {
      try {
        const data = await getBatch(batchId);
        if (cancelled) return;
        setBatch(data);
        setError(null);
        delay = POLL_MS;
        if (TERMINAL_STATUSES.includes(data.status)) return; // finished: stop polling
      } catch (e) {
        if (cancelled) return;
        if (e.status === 404 || e.status === 422) {
          setError({ message: "Batch not found. Check the link.", fatal: true });
          return;
        }
        // Keep the last good data on screen and retry with backoff.
        setError({ message: `${e.message} Retrying…`, fatal: false });
        delay = Math.min(delay * 2, MAX_BACKOFF_MS);
      }
      timer = setTimeout(poll, delay);
    }

    setBatch(null);
    setError(null);
    poll();
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [batchId]);

  return { batch, error };
}

function Summary({ batch }) {
  const failed = (batch.counts.failed ?? 0) + (batch.counts.upload_missing ?? 0);
  const done = batch.counts.done ?? 0;
  if (batch.status === "done") {
    return <p className="alert success">All {batch.total} images processed.</p>;
  }
  if (batch.status === "partial_failure") {
    return (
      <p className="alert warning">
        {done} of {batch.total} images processed. {failed} failed; see the reasons below.
      </p>
    );
  }
  if (batch.status === "failed") {
    return <p className="alert error">No images could be processed. See the reasons below.</p>;
  }
  if (batch.status === "awaiting_upload") {
    return <p className="alert warning">This batch was never started: its uploads were not confirmed.</p>;
  }
  return null;
}

export default function BatchView({ batchId, onNewBatch }) {
  const { batch, error } = usePolledBatch(batchId);
  const [failedOnly, setFailedOnly] = useState(false);

  if (error?.fatal) {
    return (
      <section className="card">
        <p className="alert error">{error.message}</p>
        <button onClick={onNewBatch}>Start a new batch</button>
      </section>
    );
  }
  if (!batch) {
    return (
      <section className="card">
        {error ? <p className="alert error">{error.message}</p> : <p className="muted">Loading batch…</p>}
      </section>
    );
  }

  const failedCount = (batch.counts.failed ?? 0) + (batch.counts.upload_missing ?? 0);
  const finished = (batch.counts.done ?? 0) + failedCount;
  const elapsed = batch.queued_at ? Math.max(0, Math.round((Date.now() - Date.parse(batch.queued_at)) / 1000)) : null;
  const terminal = TERMINAL_STATUSES.includes(batch.status);
  const pct = batch.total ? Math.round((finished / batch.total) * 100) : 0;
  const jobs = failedOnly ? batch.jobs.filter((j) => ["failed", "upload_missing"].includes(j.status)) : batch.jobs;

  return (
    <>
      <section className="card">
        <div className="batch-header">
          <div>
            <h2>Batch</h2>
            <code className="muted small">{batch.batch_id}</code>
          </div>
          <StatusBadge status={batch.status} />
        </div>

        {error && <p className="alert warning" role="status">{error.message}</p>}

        <div className="progress-row">
          <div className="bar" role="progressbar" aria-valuenow={pct} aria-valuemin="0" aria-valuemax="100">
            <div className="bar-done" style={{ width: `${((batch.counts.done ?? 0) / batch.total) * 100}%` }} />
            <div className="bar-failed" style={{ width: `${(failedCount / batch.total) * 100}%` }} />
          </div>
          <span className="pct">{finished} / {batch.total}</span>
        </div>

        <div className="counts">
          {STATUS_ORDER.filter((s) => batch.counts[s]).map((s) => (
            <span key={s} className={`count ${s}`}>
              <strong>{batch.counts[s]}</strong> {STATUS_LABEL[s]}
            </span>
          ))}
          {!terminal && (
            <span className="muted small live">
              <span className="pulse" /> live{elapsed !== null && ` · ${elapsed}s`}
            </span>
          )}
        </div>

        <Summary batch={batch} />

        <div className="list-header">
          <span>Jobs</span>
          {failedCount > 0 && (
            <label className="small">
              <input type="checkbox" checked={failedOnly} onChange={(e) => setFailedOnly(e.target.checked)} /> Failed only
            </label>
          )}
        </div>
        <div className="table-wrap">
          <table className="jobs">
            <thead>
              <tr><th>File</th><th>Status</th><th>Attempts</th><th>Error</th></tr>
            </thead>
            <tbody>
              {jobs.map((j) => (
                <tr key={j.id}>
                  <td className="name" title={j.filename}>
                    {j.filename}
                    {j.error && <div className="error-cell mobile-only">{j.error}</div>}
                  </td>
                  <td><StatusBadge status={j.status} /></td>
                  <td>{j.attempts}</td>
                  <td className="error-cell">{j.error ?? ""}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        <div className="actions">
          <button onClick={onNewBatch}>Start a new batch</button>
        </div>
      </section>

      <ResultsGallery batchId={batchId} doneCount={batch.counts.done ?? 0} terminal={terminal} />
    </>
  );
}
