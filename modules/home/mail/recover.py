"""Preview or publish a one-time, local-only work Inbox recovery."""

import argparse
from email.parser import BytesHeaderParser
import hashlib
import itertools
import os
from pathlib import Path
import tempfile


WORK = Path.home() / 'Mail/work'
DEST = WORK / 'recovered'


def require(condition, reason):
    if not condition:
        raise SystemExit(reason)


def inventory():
    require(not WORK.is_symlink() and not DEST.is_symlink(),
            'Refusing a linked work or recovery folder.')
    for box in ('inbox', 'history'):
        for part in ('cur', 'new'):
            require((WORK / box / part).is_dir(), 'Missing source Maildir.')
    require((WORK / 'history/.mbsyncstate').stat().st_size > 0,
            'Missing history baseline.')
    live = set()
    deleted = []
    missing = 0
    parser = BytesHeaderParser()
    for box in WORK.iterdir():
        require(not box.is_symlink(), 'Refusing a linked mailbox.')
        if not box.is_dir():
            continue
        for part in ('cur', 'new'):
            folder = box / part
            require(not folder.is_symlink(), 'Refusing linked Maildir data.')
            if not folder.exists():
                continue
            for path in folder.iterdir():
                if path.name.startswith('.'):
                    continue
                require(not path.is_symlink() and path.is_file(),
                        'Unexpected Maildir entry.')
                flags = path.name.partition(':2,')[2]
                if 'T' in flags and box.name != 'inbox':
                    continue
                with path.open('rb') as stream:
                    lines = itertools.takewhile(
                        lambda line: line not in (b'\n', b'\r\n'), stream)
                    headers = parser.parsebytes(b''.join(lines))
                mid = headers.get('Message-ID', '').strip().strip('<>')
                if 'T' not in flags:
                    live.add(mid)
                elif not mid:
                    missing += 1
                else:
                    deleted.append((mid, path, flags.replace('T', '')))
    plan = hashlib.sha256()
    copies = []
    for mid, path, flags in sorted(deleted):
        if mid in live:
            continue
        data = path.read_bytes()
        digest = hashlib.sha256(data).hexdigest()
        plan.update(path.name.encode() + b'\0' + digest.encode())
        copies.append((path, flags, digest))
    return copies, missing, plan.hexdigest()


def publish(copies):
    require(not DEST.exists(), 'Recovery folder already exists; inspect it.')
    # Stage outside the indexed Maildir. Publish the entire folder in one
    # rename, or leave the source untouched if the filesystem cannot do so.
    with tempfile.TemporaryDirectory(dir=WORK.parent.parent) as temp:
        staged = Path(temp) / 'recovered'
        for sub in ('cur', 'new', 'tmp'):
            (staged / sub).mkdir(parents=True, mode=0o700)
        for i, (source, flags, digest) in enumerate(copies):
            data = source.read_bytes()
            require(hashlib.sha256(data).hexdigest() == digest,
                    'Source changed during recovery. Preview again.')
            target = staged / 'cur' / f'recovered-{i}-{digest}:2,{flags}'
            with target.open('xb') as stream:
                stream.write(data)
                stream.flush()
                os.fsync(stream.fileno())
            require(target.read_bytes() == data, 'Copy verification failed.')
            stamp = source.stat().st_mtime_ns
            os.utime(target, ns=(stamp, stamp))
        require(not DEST.exists() and not DEST.is_symlink(),
                'Recovery folder appeared during staging.')
        staged.rename(DEST)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--apply', metavar='PLAN', help='apply a reviewed plan')
    args = parser.parse_args()
    os.umask(0o077)
    copies, missing, plan = inventory()
    size = sum(path.stat().st_size for path, _, _ in copies)
    print(f'candidates={len(copies)} bytes={size} missing_id={missing} plan={plan}')
    if args.apply is not None:
        require(args.apply == plan, 'Inventory changed. Review a new preview.')
        require(copies, 'Nothing to recover.')
        publish(copies)
        print(f'Published {len(copies)} verified copies in /work/recovered.')


if __name__ == '__main__':
    try:
        main()
    except OSError as error:
        raise SystemExit(f'Recovery stopped: {error.strerror}') from None
