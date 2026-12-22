"""Give this interactive launch its own endpoint, never a publication grant."""

import os
import socket
import subprocess
import sys
from pathlib import Path


home = Path.home()
profile = home / ".pi" / "contribution"
client = profile / "extension.ts"
connector = profile / "connect"
pi = home / ".pi" / "agent" / "bin" / "pi"


def private_install(path):
    info = path.stat()
    return info.st_uid == os.getuid() and not info.st_mode & 0o022


# Neither the checkout nor PATH selects the adapter. The connector must
# authenticate independently: any local process could launch this command.
try:
    if not all(private_install(p) for p in (profile, client, connector)):
        raise PermissionError("unsafe contribution profile permissions")
    if not pi.is_file() or not os.access(pi, os.X_OK):
        raise FileNotFoundError("missing personal Pi launcher")
    local, remote = socket.socketpair()
    with remote:
        endpoint = remote.fileno()
        subprocess.Popen(
            [connector, str(endpoint)],
            pass_fds=(endpoint,),
            cwd="/",
            env={"HOME": str(home), "PATH": os.defpath},
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            start_new_session=True,
        )
except OSError as error:
    print(f"Contribution unavailable: {error}", file=sys.stderr)
    os.execvp("pi", ["pi", *sys.argv[1:]])

# Preserve the foreground PID, TTY, signals and Pi's normal exit status.
local.set_inheritable(True)
os.environ["PI_CONTRIBUTION_FD"] = str(local.fileno())
os.execv(pi, [pi, "-e", client, *sys.argv[1:]])
