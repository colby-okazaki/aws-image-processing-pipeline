# Distributed Image Processing Pipeline

A batch image-processing system: users upload a batch of images, each image becomes an independent job on a queue, and a pool of workers processes them with OpenCV and writes results back to object storage. The focus is on reliability: no lost or duplicated results when workers crash mid-batch.

> Status: the full app (UI, API and workers) runs end to end locally, and the AWS deployment scripts are ready. Load/chaos testing is still to come. See [TODO.md](TODO.md).

## Tech stack

| Layer | Technology |
|---|---|
| API | Python, FastAPI |
| Workers | Python, OpenCV |
| Queue | AWS SQS (with a dead-letter queue) |
| Object storage | AWS S3 (presigned uploads and downloads) |
| Database | PostgreSQL (source of truth for job state) |
| Cache | Redis (job-status lookups only) |
| Frontend | React, Vite |
| Local dev | Docker Compose, LocalStack (S3 and SQS) |
| Deployment | Docker on a single AWS EC2 instance |

## Architecture

```
React UI ──► FastAPI ──► PostgreSQL (jobs, batches)
   │            │  └──► Redis (status cache)
   │            └──► SQS: one message per image
   │                      │
   └── presigned PUT ──► S3 (uploads) ◄── Worker(s) ──► S3 (results)
```

1. The client asks the API for a batch and receives presigned S3 upload URLs. Image bytes go straight to S3, never through the API.
2. The client confirms the upload. The API records the batch and its jobs in PostgreSQL and publishes one SQS message per image.
3. Workers pull messages, process the image, and for each job follow a strict order: **write the result to S3 → update PostgreSQL → delete the SQS message**. A crash at any step leaves the message to be redelivered, and processing is idempotent, so retries are safe.
4. Jobs that keep failing move to the dead-letter queue.
5. The UI polls the status endpoint and shows results when the batch is done.

## API

| Method | Path | Description |
|---|---|---|
| `POST` | `/batches` | Create a batch. Body: `files` (filename + content type), `operation`, `params`. Returns one presigned S3 PUT URL per file. |
| `POST` | `/batches/{id}/confirm` | Call after uploading. Checks each file is in S3, queues the uploaded ones (one SQS message each) and marks the rest `upload_missing`. Safe to call twice. |
| `GET` | `/batches/{id}` | Batch status, counts per job status, and per-job detail. Cached in Redis for 2 seconds; falls back to PostgreSQL when Redis is unavailable. |
| `GET` | `/batches/{id}/results` | Presigned download URLs for every finished job. |
| `GET` | `/jobs/{id}/result` | Presigned download URL for one job (409 until it is done). |
| `GET` | `/health` | Health check. |

Accepted image types: JPEG, PNG, WebP. Up to 500 files per batch. S3 keys are built from batch and job IDs, never from user filenames, and each job's result key is fixed up front so a retried job overwrites its result instead of duplicating it.

Batch status is derived from its jobs: `awaiting_upload` → `processing` → `done`, `partial_failure` or `failed`.

## Worker

Each worker long-polls SQS and handles one job at a time; run more workers to scale (`docker compose up --scale worker=4`). Per message:

1. Claim the job in PostgreSQL (`processing`, attempts + 1). A job that is already finished is skipped and its message deleted, so duplicate deliveries are harmless.
2. Download the source image from S3 and run the operation with OpenCV. `resize` shrinks the image to fit within `max_width` × `max_height`, keeps the aspect ratio, never upscales, and preserves PNG transparency.
3. Write the result to S3 under the job's fixed result key.
4. Mark the job `done` in PostgreSQL.
5. Delete the SQS message.

**Failure handling**

| Situation | What happens |
|---|---|
| Worker crashes at any step | The message was not deleted, so SQS redelivers it after the visibility timeout. The rerun overwrites the same result key with identical bytes, so a crash between steps 3 and 4 cannot lose or duplicate a result. |
| Transient error (S3, SQS or Postgres unavailable) | Message is retried with exponential backoff (5 s, 10 s, …) by shortening its visibility timeout. |
| Still failing on the last attempt (3) | Job is marked `failed` in PostgreSQL; SQS then moves the message to the dead-letter queue. |
| Bad input (corrupt image, missing source, unknown operation) | Job is marked `failed` with the reason and the message is deleted, since retrying cannot help. |
| Malformed message | Left alone, so it ends up in the dead-letter queue. |
| Long-running job | A heartbeat extends the message's visibility every 20 s so another worker does not pick it up. |
| `SIGTERM` (deploy, scale down) | The worker finishes its current job before exiting. |

## Frontend

A React single-page app with no UI or routing libraries.

- **Upload:** drag and drop or pick images, set the target size, then upload. Files go straight to S3 in parallel (6 at a time) with per-file progress bars. Unsupported types and files over 25 MB are skipped in the browser before anything is sent.
- **Progress:** the batch page (`#/batches/<id>`, so it can be refreshed or shared) polls the status endpoint every second and stops once the batch finishes. It shows a done/failed progress bar, counts per status, and every job with its attempts and error.
- **Results:** a thumbnail gallery that fills in as jobs finish, with a download link for each image.
- **Errors:** API validation messages, failed uploads (the batch still starts with the files that made it), failed jobs with their reason, partial-failure and all-failed summaries, an unknown batch ID, expired download links, and the API going down mid-batch (the page keeps the last data, retries with backoff and recovers on its own).

## Project layout

```
backend/    FastAPI service
worker/     SQS consumer and OpenCV processing
frontend/   React + Vite UI
infra/      PostgreSQL schema, LocalStack init script, AWS setup script (infra/aws)
scripts/    smoke tests and CI script
docker-compose.yml       local development (with LocalStack)
docker-compose.prod.yml  production on EC2 (real S3 and SQS)
```

## Running locally

Requires Docker and Node.js.

```bash
docker compose up --build        # Postgres, Redis, LocalStack, API, worker
cd frontend && npm install && npm run dev
```

- API: http://localhost:8000 (health check at `/health`, docs at `/docs`)
- UI: http://localhost:5173

LocalStack creates the S3 buckets (with CORS for browser uploads) and the SQS queue plus dead-letter queue on startup, so local development costs nothing on AWS.

On the host, Postgres listens on port 5434 and Redis on 6380, to avoid clashing with other local projects. Override with `POSTGRES_HOST_PORT` and `REDIS_HOST_PORT`.

### Tests

Smoke tests use only the Python standard library and run against the Docker stack:

```bash
docker compose up -d --wait
python3 scripts/smoke_test_api.py         # API flow: validation, uploads, confirm, error cases
python3 scripts/smoke_test_pipeline.py 25 # full pipeline: 25 images + 1 corrupt, checks every result
```

Worker unit tests run inside the worker image:

```bash
docker compose run --rm --no-deps -v "$PWD/worker/tests:/app/tests" worker \
  sh -c "pip install -q pytest && python -m pytest -q tests"
```

## Deploying to AWS

Everything runs on one EC2 instance with real S3 and SQS, sized for the free tier:

```
Browser ──► EC2 (t3.micro, Docker Compose)
   │          nginx :80 ── UI, and /api ──► FastAPI ──► Postgres, Redis
   │                                           │
   │                                           ▼
   │                                    SQS jobs queue ──► DLQ (after 3 receives)
   │                                           │
   │                                         Worker
   │                                           │
   └── presigned PUT / GET ──► S3 uploads, S3 results
```

- [`docker-compose.prod.yml`](docker-compose.prod.yml): Postgres and Redis stay inside Docker's network (no host ports), nginx serves the built UI and proxies `/api`, so the API needs no CORS. Containers restart on failure and on reboot.
- **No access keys anywhere.** The instance has an IAM role limited to the two buckets and the jobs queue, and the containers get temporary credentials from it. (The instance's metadata hop limit is set to 2 so containers can reach it.)
- S3 buckets block all public access; the browser only reaches them through presigned URLs, and CORS allows only the app's own address. Objects expire after 7 days.
- The security group allows SSH and HTTP from your IP only, until you open the UI with `public on`.

[`infra/aws/pipeline-aws.sh`](infra/aws/pipeline-aws.sh) creates and removes all of it with the AWS CLI. Every command can be rerun safely.

```bash
aws login                                        # or: aws configure
infra/aws/pipeline-aws.sh budget you@example.com # $5/month budget with email alerts, first
infra/aws/pipeline-aws.sh up                     # buckets, queues, IAM role, instance; prints the URL
infra/aws/pipeline-aws.sh status                 # instance state, URL, queue depths
infra/aws/pipeline-aws.sh deploy [git-ref]       # pull and rebuild on the instance
infra/aws/pipeline-aws.sh public on|off          # open the UI to anyone for a demo, or close it again
infra/aws/pipeline-aws.sh stop | start           # pause the instance between demos
infra/aws/pipeline-aws.sh down                   # delete everything (keeps the budget)
```

The first `up` takes about 10 minutes while the instance installs Docker and builds the images; its setup log is at `/var/log/pipeline-setup.log` (`infra/aws/pipeline-aws.sh ssh`). Defaults: region `us-east-1`, `t3.micro`, deploys `main`. Override with `AWS_REGION`, `INSTANCE_TYPE` and `DEPLOY_REF`.

**Cost:** the instance and its 20 GB disk fit in the free tier for a new account; without it, running 24/7 costs about $10/month (instance, disk and public IPv4 address). SQS and S3 cost cents at demo volume. Run `down` when you're done.
