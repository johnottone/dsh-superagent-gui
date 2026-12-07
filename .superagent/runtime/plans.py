"""Atomic, revisioned plans shared by dashboard and agent processes."""

import contextlib
import copy
import datetime
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import stat
import time

try:
    import fcntl
except ImportError:
    fcntl = None

_ID = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$")
_MAX = 256 * 1024


class PlanConflict(ValueError):
    """The proposed operation is based on a stale or decided revision."""


def _timestamp():
    return datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _history(record):
    if "history" not in record:
        record["history"] = [{"revision": record["revision"], "plan": copy.deepcopy(record["plan"]),
                              "decision": record["decision"]}]
    return record["history"]


def _directory(root):
    # Descriptor-relative operations prevent directory/symlink swap races.
    if not hasattr(os, "O_NOFOLLOW") or os.open not in os.supports_dir_fd or fcntl is None:
        raise RuntimeError("Secure plan storage is unavailable on this platform.")
    root_fd = os.open(Path(root).resolve(strict=True), os.O_RDONLY | os.O_DIRECTORY)
    try:
        super_fd = os.open(".superagent", os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=root_fd)
    finally:
        os.close(root_fd)
    try:
        try:
            os.mkdir("state", 0o700, dir_fd=super_fd)
        except FileExistsError:
            pass
        directory = os.open("state", os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=super_fd)
        info = os.fstat(directory)
        if info.st_uid != os.geteuid() or info.st_mode & 0o077:
            os.close(directory)
            raise ValueError("State directory must be private and owned by the current user.")
        return directory
    finally:
        os.close(super_fd)


def ensure_plan_storage(root):
    """Verify that secure storage is available and prepare its directory."""
    directory = _directory(root)
    os.close(directory)


def _open_regular(directory, name, flags, mode=0o600):
    fd = os.open(name, flags | os.O_NOFOLLOW, mode, dir_fd=directory)
    info = os.fstat(fd)
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
        os.close(fd)
        raise ValueError("State file must be regular and unlinked.")
    return fd


@contextlib.contextmanager
def _locked(root):
    directory = _directory(root)
    lock = None
    try:
        lock = _open_regular(directory, "plans.lock", os.O_RDWR | os.O_CREAT)
        fcntl.flock(lock, fcntl.LOCK_EX)
        yield directory
    finally:
        if lock is not None:
            fcntl.flock(lock, fcntl.LOCK_UN)
            os.close(lock)
        os.close(directory)


def _name(workflow_id):
    if not isinstance(workflow_id, str) or not _ID.fullmatch(workflow_id):
        raise ValueError("Invalid workflow ID.")
    return "plan-" + hashlib.sha256(workflow_id.encode()).hexdigest() + ".json"


def _read(directory, name):
    try:
        fd = _open_regular(directory, name, os.O_RDONLY)
    except FileNotFoundError:
        return None
    with os.fdopen(fd, "rb") as stream:
        data = stream.read(_MAX + 1)
    if len(data) > _MAX:
        raise ValueError("Plan exceeds size limit.")
    return json.loads(data)


def _write(directory, name, value):
    data = json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode()
    if len(data) > _MAX:
        raise ValueError("Plan exceeds size limit.")
    # Refuse pre-existing links even though replace itself does not follow them.
    try:
        existing = _open_regular(directory, name, os.O_RDONLY)
        os.close(existing)
    except FileNotFoundError:
        pass
    temporary = ".plan-" + secrets.token_hex(16)
    fd = _open_regular(directory, temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL)
    try:
        with os.fdopen(fd, "wb") as stream:
            stream.write(data)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, name, src_dir_fd=directory, dst_dir_fd=directory)
        os.fsync(directory)
    finally:
        try:
            os.unlink(temporary, dir_fd=directory)
        except FileNotFoundError:
            pass


def _validate(plan):
    if not isinstance(plan, dict) or set(plan) != {"strategy", "tasks", "files", "expected_results", "checks"}:
        raise ValueError("Plan must contain strategy, tasks, files, expected_results and checks.")
    if not isinstance(plan["strategy"], str) or not plan["strategy"].strip():
        raise ValueError("Strategy must be a non-empty string.")
    for key in ("expected_results", "checks"):
        if not isinstance(plan[key], list) or not plan[key] or not all(isinstance(s, str) and s.strip() for s in plan[key]):
            raise ValueError(f"{key} must be a non-empty list of non-empty strings.")
    tasks = plan["tasks"]
    if not isinstance(tasks, list) or not tasks or not all(
        isinstance(task, dict) and set(task) == {"id", "description"} and
        isinstance(task["id"], str) and _ID.fullmatch(task["id"]) and
        isinstance(task["description"], str) and task["description"].strip()
        for task in tasks
    ) or len({task["id"] for task in tasks}) != len(tasks):
        raise ValueError("tasks must contain at least one task with a unique valid ID and non-empty description.")
    if not isinstance(plan["files"], list) or not all(
        isinstance(item, dict) and set(item) == {"path", "purpose"} and
        all(isinstance(item[k], str) and item[k].strip() for k in ("path", "purpose"))
        for item in plan["files"]
    ):
        raise ValueError("files must be a list of path and purpose objects.")
    return plan


def create_plan(root, workflow_id, plan):
    """Create a new workflow plan; never overwrite an existing workflow."""
    name = _name(workflow_id)
    _validate(plan)
    with _locked(root) as directory:
        if _read(directory, name) is not None:
            raise PlanConflict("Plan already exists.")
        record = {"workflow_id": workflow_id, "revision": 1, "plan": plan, "decision": None,
                  "history": [{"revision": 1, "plan": copy.deepcopy(plan), "decision": None,
                               "created_at": _timestamp()}]}
        _write(directory, name, record)
        return record


def get_plan(root, workflow_id):
    with _locked(root) as directory:
        return _read(directory, _name(workflow_id))


def list_plans(root):
    with _locked(root) as directory:
        records = []
        for name in sorted(os.listdir(directory)):
            if re.fullmatch(r"plan-[0-9a-f]{64}\.json", name):
                record = _read(directory, name)
                if record is not None:
                    records.append(record)
        return records


def update_plan(root, workflow_id, revision, plan):
    _validate(plan)
    if type(revision) is not int:
        raise ValueError("revision must be an integer.")
    name = _name(workflow_id)
    with _locked(root) as directory:
        record = _read(directory, name)
        if record is None:
            raise ValueError("Plan not found.")
        if record["revision"] != revision:
            raise PlanConflict("Plan revision is stale.")
        history = _history(record)
        record.update(revision=revision + 1, plan=plan, decision=None)
        history.append({"revision": revision + 1, "plan": copy.deepcopy(plan), "decision": None,
                        "created_at": _timestamp()})
        _write(directory, name, record)
        return record


def decide_plan(root, workflow_id, revision, decision):
    if type(revision) is not int or decision not in ("approved", "rejected"):
        raise ValueError("Invalid plan revision or decision.")
    name = _name(workflow_id)
    with _locked(root) as directory:
        record = _read(directory, name)
        if record is None:
            raise ValueError("Plan not found.")
        if record["revision"] != revision or record["decision"] is not None:
            raise PlanConflict("Plan revision is stale or already decided.")
        record["decision"] = decision
        history = _history(record)
        history[-1]["decision"] = decision
        history[-1]["decided_at"] = _timestamp()
        _write(directory, name, record)
        return record


def wait_for_decision(root, workflow_id, revision, timeout=None, poll_interval=0.25):
    """Return a decision or changed revision, or None on timeout."""
    if type(revision) is not int or poll_interval <= 0 or (timeout is not None and timeout < 0):
        raise ValueError("Invalid revision, timeout or poll interval.")
    deadline = None if timeout is None else time.monotonic() + timeout
    while True:
        record = get_plan(root, workflow_id)
        if record is None:
            raise ValueError("Plan not found.")
        if record["revision"] != revision or record["decision"] is not None:
            return record
        if deadline is not None and time.monotonic() >= deadline:
            return None
        time.sleep(poll_interval if deadline is None else min(poll_interval, max(0, deadline - time.monotonic())))
