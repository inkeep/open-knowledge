import errno
import json
import os
import pty
import select
import sys
import tempfile
import termios
import threading
import time
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit


def run(executable, node_dir, home, timeout, ready_brain):
    deadline = time.monotonic() + timeout
    brain = str(uuid.uuid4())
    token = uuid.uuid4().hex
    upload = "synthetic-upload"
    name = "sample.png"
    done = threading.Event()
    dispatched = threading.Event()
    events = []
    got_part = False

    class Endpoint(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def reply(self, status, value=None):
            body = b"" if value is None else json.dumps(value).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def route(self):
            nonlocal got_part
            path = urlsplit(self.path).path
            if self.headers.get("Authorization") != "Bearer " + token:
                return self.reply(401)
            body = self.rfile.read(int(self.headers.get("Content-Length", 0)))
            record = dict(id=upload, brainId=brain, mode="single", status="uploading", reason=None, size=len(contents),
                          partSize=len(contents), partCount=1, partsReceived=[],
                          expiresAt="2099-01-01T00:00:00Z", path=name, name=name, requestId=None,
                          createdBy=dict(userId="usr-1", name="", image=None, email=""),
                          createdAt="2026-01-01T00:00:00Z", result=None)
            if self.command == "GET" and path.endswith("/server"):
                return self.reply(200, {})
            if self.command == "GET" and path == f"/v1/brains/{brain}":
                return self.reply(200, dict(ready_brain, id=brain))
            if self.command == "POST" and path.endswith("/uploads"):
                return self.reply(201, dict(record, kind="upload", maxConcurrentParts=1))
            if self.command == "GET" and path.endswith(f"/uploads/{upload}"):
                if got_part:
                    events.append(["status", upload])
                    dispatched.wait(max(0, deadline - time.monotonic()))
                return self.reply(200, record)
            if self.command == "PUT" and path.endswith(f"/uploads/{upload}/parts/1"):
                assert body == contents and not got_part
                assert os.tcgetpgrp(terminal) == launcher
                got_part = True
                os.write(terminal, termios.tcgetattr(terminal)[6][termios.VINTR])
                done.wait(max(0, deadline - time.monotonic()))
                return
            if self.command == "DELETE" and path.endswith(f"/uploads/{upload}"):
                events.append(["delete", upload])
                return self.reply(200, dict(record, status="incomplete", reason="abandoned"))
            self.reply(404)

        do_GET = do_POST = do_PUT = do_DELETE = route

    contents = bytes.fromhex("89504e470d0a1a0a") + bytes(127)
    (home / name).write_bytes(contents)
    with ThreadingHTTPServer(("127.0.0.1", 0), Endpoint) as server:
        resource = f"http://127.0.0.1:{server.server_port}/v1/mcp"
        pointer = dict(version=1, resource=resource, issuer=resource, keyringService="synthetic")
        for folder in [".openknowledge", ".openknowledge-cloud"]:
            (home / folder).mkdir(mode=0o700)
            (home / folder / "federated-mcp.json").write_text(json.dumps(pointer))
        auth = home / "sign-in"
        auth.touch(mode=0o600)
        auth.write_text(json.dumps(dict(resource=resource, token=token, expiresAt=int(time.time()*1000)+600000)))
        observer = home / "observe.cjs"
        observer.write_text("""
const { readSync, writeSync } = require('node:fs');
process.once('SIGINT', () => {
  if (process.pid === Number(process.env.LAUNCHER)) {
    if (!readSync(Number(process.env.RELEASE), Buffer.alloc(1))) process.exit(70);
    setImmediate(() => writeSync(2, 'launcher dispatched\\n'));
  } else {
    setImmediate(() => writeSync(2, 'worker observed interrupt\\n'));
  }
});
""")
        release, resume = os.pipe()
        os.set_inheritable(release, True)
        launcher, terminal = pty.fork()
        if launcher == 0:
            os.close(resume)
            os.chdir(home)
            os.execve(executable, [executable, "upload", name, "--brain", brain], dict(
                PATH=node_dir + ":/usr/bin:/bin", HOME=str(home), CODEX_HOME=str(home / "codex"),
                OPENKNOWLEDGE_RECLAIM_DISABLE="1", OK_CLOUD_SIGN_IN_FILE=str(auth),
                NODE_OPTIONS="--require=" + str(observer), LAUNCHER=str(os.getpid()), RELEASE=str(release)))
        os.close(release)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        output = bytearray()
        observed = False
        try:
            while True:
                if not select.select([terminal], [], [], max(0, deadline-time.monotonic()))[0]:
                    raise TimeoutError((events, output))
                try:
                    block = os.read(terminal, 8192)
                except OSError as error:
                    if error.errno != errno.EIO:
                        raise
                    break
                if not block:
                    break
                output.extend(block)
                if not observed and b"worker observed interrupt\r\n" in output:
                    observed = True
                    os.write(resume, b"1")
                if b"launcher dispatched\r\n" in output:
                    dispatched.set()
            while not (exited := os.waitpid(launcher, os.WNOHANG))[0]:
                if time.monotonic() >= deadline:
                    raise TimeoutError((events, output))
                time.sleep(0.05)
            status = exited[1]
        finally:
            os.close(resume)
            os.close(terminal)
            done.set()
            dispatched_before_exit = dispatched.is_set()
            dispatched.set()
            server.shutdown()
        return dict(part=got_part, observed=observed, dispatched=dispatched_before_exit,
                    events=events, terminal=output.decode(), rawStatus=status,
                    exited=os.WIFEXITED(status), exit=os.waitstatus_to_exitcode(status))


with tempfile.TemporaryDirectory(prefix="packed-upload-") as directory:
    print(json.dumps(run(sys.argv[1], sys.argv[2], Path(directory), float(sys.argv[3]),
                         json.loads(sys.argv[4]))))
