"""Ask once for a short-lived AWS session, then share it until it expires.

Use it in front of the command of an AWS `credential_process`. Without it,
every program that reads the profile triggers its own Touch ID request.
"""

from datetime import datetime, timezone
import fcntl
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time

# Herbert and the AWS SDKs renew a session with less than this left.
MARGIN_SECONDS = 300
# An unanswered prompt must not block every other program behind it.
PROMPT_SECONDS = 120
DARWIN_USER_TEMP_DIR = 65537


def cache_directory():
    base = os.environ.get("AWS_SESSION_ONCE_DIR")
    path = Path(base or os.confstr(DARWIN_USER_TEMP_DIR)) / "aws-session-once"
    path.mkdir(mode=0o700, exist_ok=True)
    status = path.lstat()
    if path.is_symlink() or status.st_uid != os.getuid() \
            or status.st_mode & 0o077:
        sys.exit(f"aws-session-once: {path} is not private to this user.")
    return path


def usable(text):
    """Accept only a temporary session that is not about to expire."""
    try:
        session = json.loads(text)
        expiry = datetime.fromisoformat(
            session["Expiration"].replace("Z", "+00:00"))
        left = (expiry - datetime.now(timezone.utc)).total_seconds()
        return bool(session["SessionToken"]) and left > MARGIN_SECONDS
    except (ValueError, KeyError, TypeError, AttributeError):
        return False


def cached(path):
    try:
        text = path.read_text()
    except FileNotFoundError:
        return None
    return text if usable(text) else None


def store(path, text):
    # mkstemp creates the file readable by this user only.
    handle, temporary = tempfile.mkstemp(dir=path.parent)
    with os.fdopen(handle, "w") as output:
        output.write(text)
    os.replace(temporary, path)


def ask(command):
    try:
        result = subprocess.run(command, stdout=subprocess.PIPE, text=True,
                                timeout=PROMPT_SECONDS)
    except subprocess.TimeoutExpired:
        sys.stderr.write("aws-session-once: no answer to the request.\n")
        return None
    except OSError as error:
        sys.stderr.write(f"aws-session-once: {error}\n")
        return None
    return result.stdout if result.returncode == 0 else None


def main(command):
    if command == ["--forget"]:
        shutil.rmtree(cache_directory())
        return 0
    if not command or command[0].startswith("-"):
        sys.exit("usage: aws-session-once COMMAND [ARGUMENT...] | --forget")
    arrived = time.time()
    directory = cache_directory()
    name = hashlib.sha256(json.dumps(command).encode()).hexdigest()[:16]
    path, refused = directory / name, directory / f"{name}.refused"
    text = cached(path)
    if text is None:
        with open(directory / f"{name}.lock", "w") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            text = cached(path)
            if text is None:
                # Whoever waited behind a refusal shares it: no second prompt.
                if refused.exists() and refused.stat().st_mtime >= arrived:
                    sys.exit("aws-session-once: the request was refused.")
                text = ask(command)
                if text is None:
                    refused.touch()
                    return 1
                if usable(text):
                    store(path, text)
    sys.stdout.write(text)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
