"""Worker: pulls image jobs from SQS, processes them with OpenCV and writes results to S3.

Per message, in this order:
  1. claim the job in Postgres (skip it if it is finished; fail it if out of attempts)
  2. download the source image from S3
  3. process it
  4. write the result to S3 under the job's fixed result key
  5. mark the job done in Postgres
  6. delete the SQS message

The message is deleted only after step 5 succeeds. If the worker dies at any point
before that, SQS redelivers the message once its visibility timeout expires and
another worker repeats the job. That is safe because the result key is fixed and
processing is deterministic: a repeat overwrites the same object with the same bytes,
so a crash between steps 4 and 5 cannot lose or duplicate a result.
"""
import json
import logging
import os
import random
import signal
import threading
import time
from dataclasses import dataclass

import boto3
import psycopg
from botocore.exceptions import BotoCoreError, ClientError
from psycopg.rows import dict_row

from . import config, processing
from .processing import PermanentError

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s worker: %(message)s")
log = logging.getLogger("worker")

s3 = boto3.client("s3", region_name=config.AWS_REGION, endpoint_url=config.AWS_ENDPOINT_URL)
sqs = boto3.client("sqs", region_name=config.AWS_REGION, endpoint_url=config.AWS_ENDPOINT_URL)

CONTENT_TYPES = {".jpg": "image/jpeg", ".png": "image/png", ".webp": "image/webp"}
FINISHED = ("done", "failed", "upload_missing")


@dataclass
class Job:
    job_id: str
    source_key: str
    result_key: str
    operation: str
    params: dict


class Database:
    """One autocommit connection, reopened if it breaks (e.g. Postgres restarted)."""

    def __init__(self, url: str):
        self.url = url
        self.conn: psycopg.Connection | None = None

    def execute(self, sql: str, args: tuple) -> dict | None:
        if self.conn is None or self.conn.closed:
            self.conn = psycopg.connect(self.url, autocommit=True, row_factory=dict_row, connect_timeout=5)
        try:
            return self.conn.execute(sql, args).fetchone()
        except psycopg.OperationalError:
            self.conn.close()
            self.conn = None
            raise


db = Database(config.DATABASE_URL)


class VisibilityHeartbeat:
    """Keeps a message invisible to other workers while a long job runs."""

    def __init__(self, receipt_handle: str):
        self.receipt_handle = receipt_handle
        self._stop = threading.Event()
        self._thread = threading.Thread(target=self._run, daemon=True)

    def _run(self) -> None:
        while not self._stop.wait(config.HEARTBEAT_INTERVAL):
            try:
                sqs.change_message_visibility(QueueUrl=config.JOBS_QUEUE_URL,
                                              ReceiptHandle=self.receipt_handle,
                                              VisibilityTimeout=config.VISIBILITY_TIMEOUT)
            except (BotoCoreError, ClientError) as e:
                log.warning("heartbeat failed: %s", e)

    def __enter__(self):
        self._thread.start()
        return self

    def __exit__(self, *exc):
        self._stop.set()
        self._thread.join()


def parse(body: str) -> Job:
    try:
        m = json.loads(body)
        return Job(m["job_id"], m["source_key"], m["result_key"], m["operation"], m.get("params") or {})
    except (ValueError, KeyError, TypeError) as e:
        raise PermanentError(f"malformed message: {e}") from e


def claim(job: Job) -> int | None:
    """Mark the job as processing and return this attempt's number.

    Returns None when there is nothing to do: the job is finished, unknown, or has used up
    its attempts (it is then marked failed here, since the worker that made the last attempt
    may have been killed before it could record the failure).
    """
    row = db.execute(
        "UPDATE jobs SET status = 'processing', attempts = attempts + 1, updated_at = now()"
        " WHERE id = %s AND status NOT IN ('done', 'failed', 'upload_missing') AND attempts < %s"
        " RETURNING attempts",
        (job.job_id, config.MAX_ATTEMPTS),
    )
    if row is not None:
        return row["attempts"]
    existing = db.execute("SELECT status, attempts FROM jobs WHERE id = %s", (job.job_id,))
    if existing and existing["status"] not in FINISHED:
        mark_failed(job.job_id, f"gave up after {existing['attempts']} attempts")
        log.warning("job %s failed: no attempts left (%d used)", job.job_id, existing["attempts"])
    else:
        log.info("job %s skipped: %s", job.job_id, existing["status"] if existing else "not in database")
    return None


def process(job: Job) -> None:
    try:
        source = s3.get_object(Bucket=config.UPLOAD_BUCKET, Key=job.source_key)["Body"].read()
    except ClientError as e:
        if e.response["Error"]["Code"] in ("NoSuchKey", "404"):
            raise PermanentError("source image not found in S3") from e
        raise

    ext = os.path.splitext(job.result_key)[1].lower()
    result = processing.run(job.operation, job.params, source, ext)

    s3.put_object(Bucket=config.RESULTS_BUCKET, Key=job.result_key, Body=result,
                  ContentType=CONTENT_TYPES.get(ext, "application/octet-stream"))
    if config.CHAOS_CRASH_AFTER_RESULT_WRITE and random.random() < config.CHAOS_CRASH_AFTER_RESULT_WRITE:
        # Chaos testing only (off by default): die in the window between the S3 write
        # and the Postgres update, without any cleanup, as a killed process would.
        log.warning("chaos: crashing after S3 write, before Postgres update (job %s)", job.job_id)
        os._exit(1)
    db.execute(
        "UPDATE jobs SET status = 'done', error = NULL, completed_at = now(), updated_at = now()"
        " WHERE id = %s RETURNING id",
        (job.job_id,),
    )


def mark_failed(job_id: str, error: str) -> None:
    db.execute(
        "UPDATE jobs SET status = 'failed', error = %s, updated_at = now() WHERE id = %s RETURNING id",
        (error[:1000], job_id),
    )


def delete(msg: dict) -> None:
    sqs.delete_message(QueueUrl=config.JOBS_QUEUE_URL, ReceiptHandle=msg["ReceiptHandle"])


def set_visibility(msg: dict, seconds: int) -> None:
    try:
        sqs.change_message_visibility(QueueUrl=config.JOBS_QUEUE_URL,
                                      ReceiptHandle=msg["ReceiptHandle"], VisibilityTimeout=seconds)
    except (BotoCoreError, ClientError):
        pass  # the normal visibility timeout still applies


def handle(msg: dict) -> None:
    job = None
    attempt = None
    try:
        job = parse(msg["Body"])
        attempt = claim(job)
        if attempt:
            started = time.monotonic()
            with VisibilityHeartbeat(msg["ReceiptHandle"]):
                process(job)
            log.info("job %s done in %.0f ms (attempt %d)", job.job_id, (time.monotonic() - started) * 1000, attempt)
        delete(msg)

    except PermanentError as e:
        # Retrying cannot help: record the failure and drop the message.
        log.warning("job %s failed permanently: %s", job.job_id if job else "?", e)
        if job:
            mark_failed(job.job_id, str(e))
            delete(msg)
        # A malformed message has no job to update; leave it so SQS moves it to the DLQ.

    except Exception as e:  # transient: S3, SQS or Postgres unavailable, etc.
        if attempt is None:
            # Failed before the job was claimed (e.g. Postgres down): no attempt used, retry soon.
            log.warning("job %s could not be claimed: %r", job.job_id if job else "?", e)
            set_visibility(msg, config.RETRY_BASE_DELAY)
            return
        log.warning("job %s attempt %d/%d failed: %r", job.job_id, attempt, config.MAX_ATTEMPTS, e)
        if attempt >= config.MAX_ATTEMPTS:
            mark_failed(job.job_id, f"gave up after {attempt} attempts: {e!r}")
            delete(msg)
        else:
            # Retry sooner than the full visibility timeout, with exponential backoff.
            set_visibility(msg, min(config.RETRY_BASE_DELAY * 2 ** (attempt - 1), config.VISIBILITY_TIMEOUT))


def sweep_dead_letters() -> None:
    """Deal with messages SQS moved to the dead-letter queue.

    SQS moves a message there after 10 receives without a delete. Receives are not attempts:
    a worker killed while it waits for messages, or before it claims one, still uses one up.
    So a job there may be perfectly healthy. If it has attempts left, send it back to the
    main queue; otherwise mark it failed so its batch can finish. Malformed messages stay
    in the dead-letter queue for inspection.
    """
    resp = sqs.receive_message(QueueUrl=config.DEAD_LETTER_QUEUE_URL, MaxNumberOfMessages=10, WaitTimeSeconds=0)
    for msg in resp.get("Messages", []):
        try:
            job = parse(msg["Body"])
        except PermanentError:
            sqs.change_message_visibility(QueueUrl=config.DEAD_LETTER_QUEUE_URL,
                                          ReceiptHandle=msg["ReceiptHandle"], VisibilityTimeout=12 * 3600)
            continue
        body = json.loads(msg["Body"])
        redrives = int(body.get("redrives", 0))
        row = db.execute("SELECT status, attempts FROM jobs WHERE id = %s", (job.job_id,))
        if row and row["status"] not in FINISHED:
            if row["attempts"] < config.MAX_ATTEMPTS and redrives < config.MAX_REDRIVES:
                # Sent before the delete below: a crash in between only creates a duplicate
                # message, which claim() handles.
                sqs.send_message(QueueUrl=config.JOBS_QUEUE_URL,
                                 MessageBody=json.dumps({**body, "redrives": redrives + 1}))
                log.info("job %s redriven from the dead-letter queue (%d attempts used)",
                         job.job_id, row["attempts"])
            else:
                mark_failed(job.job_id, "moved to the dead-letter queue after repeated delivery failures")
                log.warning("job %s failed: dead-lettered with no retries left", job.job_id)
        sqs.delete_message(QueueUrl=config.DEAD_LETTER_QUEUE_URL, ReceiptHandle=msg["ReceiptHandle"])


def main() -> None:
    stopping = threading.Event()

    def on_signal(signum, _frame):
        log.info("received signal %d, finishing current job then exiting", signum)
        stopping.set()

    signal.signal(signal.SIGTERM, on_signal)
    signal.signal(signal.SIGINT, on_signal)

    log.info("started, polling %s", config.JOBS_QUEUE_URL)
    next_sweep = time.monotonic() + config.DLQ_SWEEP_INTERVAL
    while not stopping.is_set():
        if config.DEAD_LETTER_QUEUE_URL and time.monotonic() >= next_sweep:
            next_sweep = time.monotonic() + config.DLQ_SWEEP_INTERVAL
            try:
                sweep_dead_letters()
            except Exception as e:
                log.warning("dead-letter sweep failed: %r", e)
        try:
            resp = sqs.receive_message(QueueUrl=config.JOBS_QUEUE_URL, MaxNumberOfMessages=1,
                                       WaitTimeSeconds=10, AttributeNames=["ApproximateReceiveCount"])
        except (BotoCoreError, ClientError) as e:
            log.warning("receive failed: %s", e)
            time.sleep(2)
            continue
        for msg in resp.get("Messages", []):
            try:
                handle(msg)
            except Exception as e:
                # e.g. Postgres down while recording a failure. The message was not deleted,
                # so SQS will redeliver it; keep the worker alive.
                log.error("unhandled error for message %s: %r", msg.get("MessageId"), e)
    log.info("stopped")


if __name__ == "__main__":
    main()
