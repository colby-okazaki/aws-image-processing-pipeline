import { useEffect, useState } from "react";
import { getResults } from "../api.js";

// Presigned links expire after 15 minutes; fetch fresh ones once they are this old.
const LINK_MAX_AGE_MS = 10 * 60 * 1000;

export default function ResultsGallery({ batchId, doneCount, terminal }) {
  const [results, setResults] = useState([]);
  const [fetchedAt, setFetchedAt] = useState(0);
  const [error, setError] = useState(null);

  // Refetch whenever more jobs finish. Links already shown are kept, so thumbnails don't reload.
  useEffect(() => {
    if (doneCount === 0) return;
    let cancelled = false;
    getResults(batchId)
      .then((data) => {
        if (cancelled) return;
        setResults((prev) => {
          const known = new Map(prev.map((r) => [r.job_id, r]));
          return data.results.map((r) => known.get(r.job_id) ?? r);
        });
        setFetchedAt(Date.now());
        setError(null);
      })
      .catch((e) => !cancelled && setError(e.message));
    return () => {
      cancelled = true;
    };
  }, [batchId, doneCount]);

  async function refreshLinks() {
    try {
      const data = await getResults(batchId);
      setResults(data.results);
      setFetchedAt(Date.now());
      setError(null);
    } catch (e) {
      setError(e.message);
    }
  }

  if (doneCount === 0) return null;
  const stale = fetchedAt && Date.now() - fetchedAt > LINK_MAX_AGE_MS;

  return (
    <section className="card">
      <div className="list-header">
        <h2>Results</h2>
        <span className="muted small">
          {results.length} image{results.length === 1 ? "" : "s"}
          {!terminal && " so far"}
        </span>
      </div>
      {error && <p className="alert error">Couldn't load results: {error}</p>}
      {stale && (
        <p className="alert warning">
          Download links expire after 15 minutes. <button className="link" onClick={refreshLinks}>Refresh links</button>
        </p>
      )}
      <ul className="gallery">
        {results.map((r) => (
          <li key={r.job_id}>
            <a href={r.download_url} title={`Download ${r.filename}`}>
              <img src={r.download_url} alt={r.filename} loading="lazy" />
            </a>
            <div className="caption">
              <span className="name" title={r.filename}>{r.filename}</span>
              <a className="small" href={r.download_url}>Download</a>
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}
