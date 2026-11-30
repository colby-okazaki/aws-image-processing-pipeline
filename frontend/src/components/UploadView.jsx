import { useRef, useState } from "react";
import { ALLOWED_TYPES, MAX_FILES, MAX_FILE_BYTES, confirmBatch, createBatch } from "../api.js";
import { runWithConcurrency, uploadToS3 } from "../upload.js";

const UPLOAD_CONCURRENCY = 6;
let nextId = 0;

function describeRejection(file) {
  if (!ALLOWED_TYPES.includes(file.type)) return "not a JPEG, PNG or WebP image";
  if (file.size > MAX_FILE_BYTES) return `larger than ${MAX_FILE_BYTES / 1024 / 1024} MB`;
  return null;
}

function formatBytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

export default function UploadView({ onBatchStarted }) {
  const [files, setFiles] = useState([]); // { id, file, rejected }
  const [maxWidth, setMaxWidth] = useState(1024);
  const [maxHeight, setMaxHeight] = useState(1024);
  const [phase, setPhase] = useState("idle"); // idle | creating | uploading | confirming
  const [progress, setProgress] = useState({}); // id -> 0..1, or "failed"
  const [error, setError] = useState(null);
  const [dragging, setDragging] = useState(false);
  const inputRef = useRef(null);

  const accepted = files.filter((f) => !f.rejected);
  const rejected = files.filter((f) => f.rejected);
  const busy = phase !== "idle";
  const tooMany = accepted.length > MAX_FILES;
  const badSize = !(maxWidth >= 1 && maxWidth <= 8192 && maxHeight >= 1 && maxHeight <= 8192);

  function addFiles(list) {
    const added = Array.from(list).map((file) => ({ id: nextId++, file, rejected: describeRejection(file) }));
    setFiles((prev) => [...prev, ...added]);
    setError(null);
  }

  function removeFile(id) {
    setFiles((prev) => prev.filter((f) => f.id !== id));
  }

  async function start() {
    setError(null);
    setProgress({});
    try {
      setPhase("creating");
      const batch = await createBatch(accepted.map((f) => f.file), { max_width: maxWidth, max_height: maxHeight });

      setPhase("uploading");
      // The API returns upload targets in the same order as the files it was given.
      const results = await runWithConcurrency(
        batch.uploads.map((target, i) => async () => {
          const item = accepted[i];
          try {
            await uploadToS3(target.upload_url, item.file, target.content_type, (p) =>
              setProgress((prev) => ({ ...prev, [item.id]: p })),
            );
            setProgress((prev) => ({ ...prev, [item.id]: 1 }));
          } catch (e) {
            setProgress((prev) => ({ ...prev, [item.id]: "failed" }));
            throw e;
          }
        }),
        UPLOAD_CONCURRENCY,
      );

      const failed = results.filter((r) => !r.ok).length;
      if (failed === results.length) {
        throw new Error("Every upload failed, so the batch was not started. Check that S3 (LocalStack) is running.");
      }

      // Files that failed to upload are marked "upload_missing" by the API; the rest are queued.
      setPhase("confirming");
      await confirmBatch(batch.batch_id);
      onBatchStarted(batch.batch_id);
    } catch (e) {
      setError(e.message);
      setPhase("idle");
    }
  }

  const uploadedCount = Object.values(progress).filter((p) => p === 1).length;
  const failedCount = Object.values(progress).filter((p) => p === "failed").length;

  return (
    <section className="card">
      <h2>New batch</h2>

      <div
        className={`dropzone${dragging ? " dragging" : ""}${busy ? " disabled" : ""}`}
        onClick={() => !busy && inputRef.current?.click()}
        onDragOver={(e) => {
          e.preventDefault();
          if (!busy) setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDragging(false);
          if (!busy) addFiles(e.dataTransfer.files);
        }}
        role="button"
        tabIndex={0}
        onKeyDown={(e) => (e.key === "Enter" || e.key === " ") && !busy && inputRef.current?.click()}
      >
        <strong>Drop images here or click to choose</strong>
        <span className="muted">JPEG, PNG or WebP · up to {MAX_FILES} files · {MAX_FILE_BYTES / 1024 / 1024} MB each</span>
        <input
          ref={inputRef}
          type="file"
          multiple
          accept={ALLOWED_TYPES.join(",")}
          hidden
          data-testid="file-input"
          onChange={(e) => {
            addFiles(e.target.files);
            e.target.value = "";
          }}
        />
      </div>

      <div className="options">
        <span className="label">Resize to fit within</span>
        <label>
          <input type="number" min="1" max="8192" value={maxWidth} disabled={busy}
                 onChange={(e) => setMaxWidth(Number(e.target.value))} aria-label="Max width" />
          <span className="muted">px wide</span>
        </label>
        <span className="muted">×</span>
        <label>
          <input type="number" min="1" max="8192" value={maxHeight} disabled={busy}
                 onChange={(e) => setMaxHeight(Number(e.target.value))} aria-label="Max height" />
          <span className="muted">px high</span>
        </label>
      </div>
      <p className="muted small">Aspect ratio is kept and images are never enlarged.</p>

      {files.length > 0 && (
        <>
          <div className="list-header">
            <span>
              {accepted.length} file{accepted.length === 1 ? "" : "s"} ready
              {rejected.length > 0 && <span className="warn-text"> · {rejected.length} skipped</span>}
            </span>
            {!busy && <button className="link" onClick={() => setFiles([])}>Clear all</button>}
          </div>
          <ul className="file-list">
            {files.map(({ id, file, rejected: reason }) => {
              const p = progress[id];
              return (
                <li key={id} className={reason ? "rejected" : ""}>
                  <span className="name" title={file.name}>{file.name}</span>
                  <span className="muted small">{reason ?? formatBytes(file.size)}</span>
                  {p === "failed" ? (
                    <span className="badge failed">upload failed</span>
                  ) : p !== undefined ? (
                    <progress value={p} max="1" aria-label={`Upload progress for ${file.name}`} />
                  ) : (
                    !busy && <button className="link" onClick={() => removeFile(id)} aria-label={`Remove ${file.name}`}>Remove</button>
                  )}
                </li>
              );
            })}
          </ul>
        </>
      )}

      {tooMany && <p className="alert error">A batch can have at most {MAX_FILES} files. Remove {accepted.length - MAX_FILES}.</p>}
      {badSize && <p className="alert error">Width and height must be between 1 and 8192.</p>}
      {error && <p className="alert error" role="alert">{error}</p>}

      <div className="actions">
        <button className="primary" onClick={start} disabled={busy || accepted.length === 0 || tooMany || badSize}>
          {phase === "creating" && "Creating batch…"}
          {phase === "uploading" && `Uploading ${uploadedCount + failedCount} / ${accepted.length}…`}
          {phase === "confirming" && "Starting processing…"}
          {phase === "idle" && `Upload and process ${accepted.length || ""} image${accepted.length === 1 ? "" : "s"}`}
        </button>
      </div>
    </section>
  );
}
