"""WSL Exec Linux worker. One single-threaded router, one subreaper per job."""
import base64
import ctypes
import json
import os
import selectors
import signal
import socket
import subprocess
import tempfile
import time


def frame(**fields):
    return (json.dumps(fields, separators=(",", ":")) + "\n").encode()


def descendants():
    # After each parent's death, this task's subreaper adopts its orphans.
    with open("/proc/thread-self/children", encoding="ascii") as children:
        return [int(pid) for pid in children.read().split()]


def cleanup(proc):
    if proc is None:
        return True
    try:
        if proc.returncode is None:
            os.killpg(proc.pid, signal.SIGTERM)
    except ProcessLookupError:
        pass
    start = time.monotonic()
    while True:
        proc.poll()
        if proc.returncode is not None:
            try:
                while os.waitpid(-1, os.WNOHANG)[0]:
                    pass
            except ChildProcessError:
                return True
        elapsed = time.monotonic() - start
        if elapsed > 3:
            return False
        for pid in descendants():
            try:
                os.kill(pid, signal.SIGKILL if elapsed >= 0.35 else signal.SIGTERM)
            except ProcessLookupError:
                pass
        time.sleep(0.015)


def payload_fd(name, data):
    fd = os.memfd_create(name)
    with os.fdopen(fd, "wb", closefd=False) as stream:
        stream.write(data)
    os.lseek(fd, 0, os.SEEK_SET)
    return fd


def supervise(channel, task, args):
    proc = None
    reason = None
    error = None
    logs = {}
    streams = selectors.DefaultSelector()
    connected = True

    def send(**fields):
        nonlocal connected
        if connected:
            try:
                channel.sendall(frame(id=task, **fields))
            except OSError:
                connected = False

    def drain(key):
        chunk = os.read(key.fd, 49152)
        if not chunk:
            streams.unregister(key.fd)
        else:
            if key.data in logs:
                logs[key.data].write(chunk)
            send(stream=key.data, data=base64.b64encode(chunk).decode("ascii"))

    try:
        # PR_SET_CHILD_SUBREAPER: also adopt children that change sessions.
        if ctypes.CDLL(None).prctl(36, 1, 0, 0, 0) != 0:
            raise RuntimeError("Cannot register Linux task subreaper")
        descendants()
        target = os.path.expanduser("~") if args["cwd"] == "~" else args["cwd"]
        os.chdir(target)
        cwd = os.getcwd()
        env = dict(os.environ)
        env.update(args.get("env", {}))
        env["PWD"] = cwd
        script = payload_fd("script", args["command"].encode() + b"\0")
        data = (base64.b64decode(args["stdin_base64"], validate=True)
                if "stdin_base64" in args else args.get("stdin", "").encode())
        source = payload_fd("stdin", data)
        ready, notify = os.pipe()
        if args["output_mode"] == "file":
            for name in ("stdout", "stderr"):
                logs[name] = tempfile.NamedTemporaryFile(
                    dir="/tmp", prefix="wsl-exec-", suffix="." + name, delete=False)
                send(log=name, path=logs[name].name)
        # Keep profile input, command text, stdin and status on separate descriptors.
        launch = (
            'builtin cd -- "$1" || exit 125\n'
            'set --\n'
            f'exec 0<&{source} {source}<&-\n'
            f'printf R >&{notify}; exec {notify}>&-\n'
            f'IFS= read -r -d "" wsl_exec_payload <&{script} || exit 125\n'
            f'exec {script}<&-\n'
            'eval -- "$wsl_exec_payload"'
        )
        mode = "-lc" if args["shell_mode"] == "login" else "-c"
        signal.signal(signal.SIGHUP, signal.SIG_DFL)
        proc = subprocess.Popen(
            ["/bin/bash", mode, launch, "bash", cwd],
            env=env, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
            stderr=subprocess.PIPE, start_new_session=True,
            pass_fds=(script, source, notify))
        signal.signal(signal.SIGHUP, signal.SIG_IGN)
        for fd in (script, source, notify):
            os.close(fd)
        send(pid=proc.pid, actual_cwd=cwd)
        streams.register(channel, 1, "control")
        os.set_blocking(ready, False)
        streams.register(ready, 1, "ready")
        streams.register(proc.stdout, 1, "stdout")
        streams.register(proc.stderr, 1, "stderr")
        deadline = time.monotonic() + 30
        started = False
        while True:
            left = deadline - time.monotonic()
            if not connected:
                reason = "cancelled"
                break
            if proc.poll() is not None:
                break
            if left <= 0:
                reason = "linux" if started else "watchdog"
                break
            for key, _ in streams.select(min(0.05, left)):
                if key.data == "control":
                    reason = "cancelled"
                    break
                if key.data == "ready":
                    if os.read(ready, 1):
                        started = True
                        deadline = time.monotonic() + args["timeout_ms"] / 1000
                        send(started=True)
                    streams.unregister(ready)
                else:
                    drain(key)
            if reason:
                break
        if not started and not reason:
            # A fast command may exit before the first select().
            if ready in streams.get_map() and os.read(ready, 1):
                started = True
            if not started:
                error = "Bash exited before starting the command"
    except Exception as exc:
        error = str(exc)
    finally:
        try:
            clean = cleanup(proc)
            for key in list(streams.get_map().values()):
                if key.data in ("stdout", "stderr"):
                    os.set_blocking(key.fd, False)
                    try:
                        while key.fd in streams.get_map():
                            drain(key)
                    except BlockingIOError:
                        pass
            for log in logs.values():
                log.close()
        except Exception as exc:
            clean = False
            error = error or str(exc)
        code = proc.returncode if proc else None
        send(done=True, code=code, reason=reason, error=error, clean=clean)


def router():
    # Only this process writes to WSL stdout. Each child has a private socket.
    signal.signal(signal.SIGCHLD, signal.SIG_IGN)
    signal.signal(signal.SIGHUP, signal.SIG_IGN)
    poll = selectors.DefaultSelector()
    poll.register(0, 1, None)
    channels = {}
    buffers = {None: bytearray()}

    def dispatch(req):
        task = req["id"]
        if req.get("cancel"):
            if task in channels:
                try:
                    channels[task].shutdown(socket.SHUT_WR)
                except OSError:
                    pass
            return
        parent, child = socket.socketpair()
        if os.fork() == 0:
            parent.close()
            for old in channels.values():
                old.close()
            poll.close()
            signal.signal(signal.SIGCHLD, signal.SIG_DFL)
            with open(os.devnull, "r+b") as null:
                for fd in (0, 1, 2):
                    os.dup2(null.fileno(), fd)
            try:
                supervise(child, task, req["args"])
            finally:
                os._exit(0)
        child.close()
        channels[task] = parent
        buffers[task] = bytearray()
        poll.register(parent, 1, task)

    while True:
        for key, _ in poll.select():
            task = key.data
            block = os.read(key.fd, 65536)
            if not block:
                if task is None:
                    return
                poll.unregister(key.fd)
                channels.pop(task).close()
                buffers.pop(task)
                print(json.dumps(dict(id=task, closed=True)), flush=True)
                continue
            buf = buffers[task]
            pos = len(buf)
            buf.extend(block)
            while (end := buf.find(b"\n", pos)) != -1:
                line = bytes(buf[:end])
                del buf[:end+1]
                pos = 0
                if task is None:
                    try:
                        req = json.loads(line)
                        dispatch(req)
                    except OSError as exc:
                        print(json.dumps(dict(id=req["id"], error=str(exc), done=True)), flush=True)
                else:
                    print(line.decode("ascii"), flush=True)


router()


