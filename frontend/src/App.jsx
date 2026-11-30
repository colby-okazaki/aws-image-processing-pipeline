import { useEffect, useState } from "react";
import BatchView from "./components/BatchView.jsx";
import UploadView from "./components/UploadView.jsx";

// Minimal hash routing: "#/batches/<id>" shows a batch, anything else the upload form.
// Keeps batch pages shareable and refreshable without a router dependency.
function batchIdFromHash() {
  const m = window.location.hash.match(/^#\/batches\/([0-9a-f-]{36})$/i);
  return m ? m[1] : null;
}

export default function App() {
  const [batchId, setBatchId] = useState(batchIdFromHash);

  useEffect(() => {
    const onHash = () => setBatchId(batchIdFromHash());
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  return (
    <div className="app">
      <header>
        <a href="#" className="brand">Image Pipeline</a>
        <span className="muted small">Batch image processing on S3, SQS and OpenCV workers</span>
      </header>
      <main>
        {batchId ? (
          <BatchView batchId={batchId} onNewBatch={() => (window.location.hash = "")} />
        ) : (
          <UploadView onBatchStarted={(id) => (window.location.hash = `/batches/${id}`)} />
        )}
      </main>
    </div>
  );
}
