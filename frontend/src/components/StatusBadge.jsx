const LABELS = {
  awaiting_upload: "awaiting upload",
  upload_missing: "upload missing",
  partial_failure: "partial failure",
};

export default function StatusBadge({ status }) {
  return <span className={`badge ${status}`}>{LABELS[status] ?? status}</span>;
}
