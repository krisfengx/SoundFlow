from __future__ import annotations

import errno
import os
import time
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path


class RuntimeLockBusy(RuntimeError):
    pass


#: 打开锁文件时对 Windows 瞬时共享冲突的重试上限（秒）。
_OPEN_RETRY_BUDGET = 2.0


def _open_lock_file(path: Path, deadline: float):
    """打开（必要时创建）锁文件，对 Windows 的瞬时共享冲突重试。

    两个进程同时第一次创建同一个 `.lock` 时，Windows 会有一方拿到
    ``Permission denied``（文件正处于创建/删除的瞬时状态，或被索引、杀软短暂占用）。
    这不是真的没有权限，稍等就会成功 —— 直接抛错会把并发安装变成"其中一个莫名失败"。
    """
    while True:
        try:
            return path.open("a+b")
        except OSError as exc:
            if exc.errno not in {errno.EACCES, errno.EPERM}:
                raise
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise
            time.sleep(min(0.02, remaining))


@contextmanager
def runtime_lock(path: Path, *, timeout: float = 5.0, allow_read_only: bool = False) -> Iterator[bool]:
    """Yield whether repairs are allowed; read-only queries never use a separate lock file."""
    writable = True
    deadline = time.monotonic() + timeout
    # 打开锁文件的重试预算单独收窄：Windows 的共享冲突是毫秒级的瞬时状态，
    # 没必要让一个"确实没有权限"的调用卡满整个 timeout（默认 5s）。
    open_deadline = min(deadline, time.monotonic() + _OPEN_RETRY_BUDGET)
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        handle = _open_lock_file(path, open_deadline)
    except OSError as exc:
        if not allow_read_only or exc.errno not in {errno.EACCES, errno.EPERM, errno.EROFS}:
            raise
        writable = False
        try:
            # An existing lock must still exclude writers, even if we can only read it.
            handle = path.open("rb")
        except FileNotFoundError:
            # A read-only installation may never have had a lock file. Allow observation
            # only: no recovery, cache persistence, or environment repair is safe here.
            yield False
            return
    # Keep the lock file after release: unlinking it could create two independently locked
    # inodes while another process still holds the original file open.
    with handle:
        if os.name == "nt":
            import msvcrt
            # Windows byte locks may extend beyond EOF. Avoid an initialization write,
            # which could race a reader already holding the lock on an empty file.
        else:
            import fcntl

        while True:
            try:
                if os.name == "nt":
                    handle.seek(0)
                    msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
                else:
                    fcntl.flock(handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except OSError as exc:
                if exc.errno not in {errno.EACCES, errno.EAGAIN, errno.EDEADLK}:
                    raise
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise RuntimeLockBusy("Runtime environment management is busy") from exc
                time.sleep(min(0.05, remaining))
        try:
            yield writable
        finally:
            if os.name == "nt":
                handle.seek(0)
                msvcrt.locking(handle.fileno(), msvcrt.LK_UNLCK, 1)
            else:
                fcntl.flock(handle.fileno(), fcntl.LOCK_UN)
