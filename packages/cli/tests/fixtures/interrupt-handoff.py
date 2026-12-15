import errno
import os
import pty
import re
import select
import sys
import termios
import time


def wait_until_exit(pid, deadline, evidence):
    while True:
        exited, status = os.waitpid(pid, os.WNOHANG)
        if exited:
            return status
        if time.monotonic() >= deadline:
            raise TimeoutError(f"waiting for {pid} to exit: {evidence!r}")
        time.sleep(0.05)


def run():
    timeout = int(os.environ["HANDOFF_TEST_TIMEOUT"]) / 1000
    deadline = time.monotonic() + timeout
    release, resume = os.pipe()
    os.set_inheritable(release, True)
    launcher, terminal = pty.fork()
    if launcher == 0:
        os.close(resume)
        os.environ["HANDOFF_RELEASE_FD"] = str(release)
        os.execv(sys.argv[1], sys.argv[1:])

    os.close(release)
    transcript = bytearray()

    def read_until(pattern=None):
        while True:
            if pattern is not None:
                match = re.search(pattern, transcript)
                if match:
                    return match
            remaining = deadline - time.monotonic()
            if remaining <= 0 or not select.select([terminal], [], [], remaining)[0]:
                raise TimeoutError(f"waiting for {pattern!r}: {transcript!r}")
            try:
                block = os.read(terminal, 8192)
            except OSError as error:
                if error.errno != errno.EIO:
                    raise
                block = b""
            if not block:
                return None
            transcript.extend(block)

    try:
        ready = read_until(rb"receiver (\d+) tty=true\r?\n")
        if not ready:
            raise RuntimeError(f"receiver failed to start: {transcript!r}")
        receiver = int(ready[1])
        os.write(terminal, b"sample\n")
        if not read_until(rb"read sample\r?\n"):
            raise RuntimeError(f"stdin did not reach receiver: {transcript!r}")
        foreground = os.tcgetpgrp(terminal)
        launcher_in_group = os.getpgid(launcher) == foreground
        receiver_in_group = os.getpgid(receiver) == foreground
        os.write(terminal, termios.tcgetattr(terminal)[6][termios.VINTR])
        if receiver_in_group and not read_until(rb"receiver observed interrupt\r?\n"):
            raise RuntimeError(f"foreground interrupt not observed: {transcript!r}")
        can_finish = True
        if launcher != receiver and launcher_in_group:
            os.write(resume, b"1")
            can_finish = read_until(rb"launcher dispatched\r?\n") is not None
        if can_finish and read_until(rb"cleanup started\r?\n"):
            os.write(terminal, b"finish\n")
        read_until()
        status = wait_until_exit(launcher, deadline, transcript)
        print(transcript.decode(), end="")
        print(f"launcher exit {os.waitstatus_to_exitcode(status)}")
    finally:
        os.close(resume)
        os.close(terminal)


run()
