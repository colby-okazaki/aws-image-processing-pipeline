export const API_URL = import.meta.env.VITE_API_URL ?? "http://localhost:8000";

export const ALLOWED_TYPES = ["image/jpeg", "image/png", "image/webp"];
export const MAX_FILES = 500;
export const MAX_FILE_BYTES = 25 * 1024 * 1024;
export const TERMINAL_STATUSES = ["done", "partial_failure", "failed"];

export class ApiError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

async function request(method, path, body) {
  let res;
  try {
    res = await fetch(`${API_URL}${path}`, {
      method,
      headers: body ? { "Content-Type": "application/json" } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new ApiError(`Can't reach the API at ${API_URL}. Is it running?`, 0);
  }
  if (!res.ok) {
    let detail = res.statusText;
    try {
      const data = await res.json();
      detail = formatDetail(data.detail) ?? detail;
    } catch {
      /* non-JSON error body */
    }
    throw new ApiError(detail, res.status);
  }
  return res.json();
}

// FastAPI returns either a string or a list of validation errors.
function formatDetail(detail) {
  if (typeof detail === "string") return detail;
  if (Array.isArray(detail)) return detail.map((d) => `${d.loc?.slice(1).join(".")}: ${d.msg}`).join("; ");
  return null;
}

export const createBatch = (files, params) =>
  request("POST", "/batches", {
    files: files.map((f) => ({ filename: f.name, content_type: f.type, size: f.size })),
    operation: "resize",
    params,
  });

export const confirmBatch = (batchId) => request("POST", `/batches/${batchId}/confirm`);
export const getBatch = (batchId) => request("GET", `/batches/${batchId}`);
export const getResults = (batchId) => request("GET", `/batches/${batchId}/results`);
