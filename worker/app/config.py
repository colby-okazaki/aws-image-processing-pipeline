import os


def _int(name: str, default: int) -> int:
    return int(os.environ.get(name, default))


DATABASE_URL = os.environ.get("DATABASE_URL", "postgresql://pipeline:pipeline@localhost:5434/pipeline")
AWS_REGION = os.environ.get("AWS_REGION", "us-east-1")
AWS_ENDPOINT_URL = os.environ.get("AWS_ENDPOINT_URL") or None
UPLOAD_BUCKET = os.environ.get("UPLOAD_BUCKET", "pipeline-uploads")
RESULTS_BUCKET = os.environ.get("RESULTS_BUCKET", "pipeline-results")
JOBS_QUEUE_URL = os.environ.get("JOBS_QUEUE_URL", "")
DEAD_LETTER_QUEUE_URL = os.environ.get("DEAD_LETTER_QUEUE_URL", "")

# Must match the queue's VisibilityTimeout. While a job runs, a heartbeat keeps
# extending visibility so a slow job is not redelivered to another worker.
VISIBILITY_TIMEOUT = _int("VISIBILITY_TIMEOUT", 60)
HEARTBEAT_INTERVAL = _int("HEARTBEAT_INTERVAL", 20)

# Processing attempts per job, counted in Postgres when a worker claims the job. Not SQS's
# receive count: a worker killed before it claims a message still uses up a receive.
# The queue's maxReceiveCount (10) is only a backstop for messages no worker can claim.
MAX_ATTEMPTS = _int("MAX_ATTEMPTS", 3)
RETRY_BASE_DELAY = _int("RETRY_BASE_DELAY", 5)  # seconds; doubled on each attempt

# Messages that reach the dead-letter queue are checked this often. A job that still has
# attempts left is sent back to the main queue (at most MAX_REDRIVES times); otherwise it
# is marked failed, so its batch always finishes.
DLQ_SWEEP_INTERVAL = _int("DLQ_SWEEP_INTERVAL", 30)
MAX_REDRIVES = _int("MAX_REDRIVES", 3)

# Chaos testing only: probability (0-1) that the worker exits right after writing a
# result to S3 and before updating Postgres. Always 0 outside scripts/bench.py.
CHAOS_CRASH_AFTER_RESULT_WRITE = float(os.environ.get("CHAOS_CRASH_AFTER_RESULT_WRITE", 0))
