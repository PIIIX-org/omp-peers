# SPDX-License-Identifier: MIT OR Apache-2.0
# Copyright (c) 2026 PIIIX-org contributors
"""Windows-only watcher boundaries: private files and cancellable local byte pipes."""
import _winapi
import ctypes as c
from ctypes import wintypes as w
import errno
import json
import msvcrt
import os
from pathlib import Path
import re
import secrets
import stat


kernel = c.WinDLL("kernel32", use_last_error=True)
advapi = c.WinDLL("advapi32", use_last_error=True)
HANDLE, PTR, DWORD = w.HANDLE, w.LPVOID, w.DWORD


def api(lib, name, result, *args):
    function = getattr(lib, name)
    function.restype, function.argtypes = result, args
    return function


class Attributes(c.Structure):
    _fields_ = [("size", DWORD), ("descriptor", PTR), ("inherit", w.BOOL)]


close = api(kernel, "CloseHandle", w.BOOL, HANDLE)
free = api(kernel, "LocalFree", PTR, PTR)
get_token = api(advapi, "OpenProcessToken", w.BOOL, HANDLE, DWORD, PTR)
token_info = api(advapi, "GetTokenInformation", w.BOOL, HANDLE, DWORD, PTR, DWORD, PTR)
equal = api(advapi, "EqualSid", w.BOOL, PTR, PTR)
sid_string = api(advapi, "ConvertSidToStringSidW", w.BOOL, PTR, PTR)
from_sddl = api(advapi, "ConvertStringSecurityDescriptorToSecurityDescriptorW", w.BOOL, w.LPCWSTR, DWORD, PTR, PTR)
security_info = api(advapi, "GetSecurityInfo", DWORD, HANDLE, DWORD, DWORD, PTR, PTR, PTR, PTR, PTR)
get_ace = api(advapi, "GetAce", w.BOOL, PTR, DWORD, PTR)
create_directory = api(kernel, "CreateDirectoryW", w.BOOL, w.LPCWSTR, PTR)
create_file = api(kernel, "CreateFileW", HANDLE, w.LPCWSTR, DWORD, DWORD, PTR, DWORD, DWORD, HANDLE)
drive_type = api(kernel, "GetDriveTypeW", DWORD, w.LPCWSTR)
open_process = api(kernel, "OpenProcess", HANDLE, DWORD, w.BOOL, DWORD)
process_times = api(kernel, "GetProcessTimes", w.BOOL, HANDLE, PTR, PTR, PTR, PTR)
pipe_pid = api(kernel, "GetNamedPipeServerProcessId", w.BOOL, HANDLE, PTR)


def require(ok):
    if not ok:
        raise c.WinError(c.get_last_error())


def token_user(process, field=1):
    token = HANDLE()
    require(get_token(process, 8, c.byref(token)))  # TOKEN_QUERY
    try:
        buffer = c.create_string_buffer(128)
        require(token_info(token, field, buffer, len(buffer), c.byref(DWORD())))
        return buffer  # TOKEN_USER and TOKEN_OWNER own the SID in their first field.
    finally:
        close(token)


USER = token_user(-1)
SID = PTR.from_buffer(USER)
DEFAULT_OWNER = token_user(-1, 4)  # TokenOwner; elevated tokens may default to Administrators.


def attributes():
    text = w.LPWSTR()
    require(sid_string(SID, c.byref(text)))
    try:
        descriptor = PTR()
        require(from_sddl(f"O:{text.value}D:P(A;OICI;FA;;;{text.value})", 1, c.byref(descriptor), None))
        return Attributes(c.sizeof(Attributes), descriptor, False)
    finally:
        free(text)


def local(path, *, missing=False):
    path = Path(path)
    if not re.fullmatch(r"[a-zA-Z]:\\", path.anchor) or drive_type(path.anchor) != 3:
        raise ValueError("a local fixed drive is required")
    current = Path(path.anchor)
    for part in path.parts[1:]:
        current /= part
        if ":" in part or part.endswith((" ", ".")) or current.is_reserved():
            raise ValueError("unsafe path component")
        try:
            info = current.lstat()
        except FileNotFoundError:
            if missing and current == path:
                return
            raise
        if info.st_file_attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT:
            raise ValueError("reparse points refused")


def check_acl(handle, directory):
    owner, acl, descriptor, ace = PTR(), PTR(), PTR(), PTR()
    status = security_info(handle, 1, 5, c.byref(owner), None, c.byref(acl), None, c.byref(descriptor))
    if status:
        raise c.WinError(status)
    try:
        if (not owner or not equal(SID, owner) or not acl or c.c_ushort.from_address(acl.value + 4).value != 1
                or not get_ace(acl, 0, c.byref(ace)) or c.c_byte.from_address(ace.value).value != 0
                or not equal(SID, ace.value + 8)
                or (directory and c.c_byte.from_address(ace.value + 1).value & 15 != 3)):
            raise PermissionError("expected a current-user-only Windows ACL")
    finally:
        free(descriptor)


def checked_handle(path, *, directory=False, mode=3, host_log=False):
    # OPEN_EXISTING (3), OPEN_ALWAYS (4) or CREATE_NEW (1). Open the reparse
    # point itself, never its target. Check the descriptor of this very handle.
    local(path, missing=mode != 3)
    attrs = attributes() if mode != 3 else None
    try:
        handle = create_file(str(path), 0x80000000 if mode == 3 else 0xc0000000, 7,
                             c.byref(attrs) if attrs else None, mode, 0x02200000, None)
        require(handle != HANDLE(-1).value)
    finally:
        if attrs:
            free(attrs.descriptor)
    try:
        if host_log:
            # OMP, not the plugin, creates these logs with inherited permissions.
            # Only read a log owned by this account or its default token owner.
            owner, descriptor = PTR(), PTR()
            status = security_info(handle, 1, 1, c.byref(owner), None, None, None, c.byref(descriptor))
            if status:
                raise c.WinError(status)
            try:
                if not owner or not (equal(SID, owner) or equal(PTR.from_buffer(DEFAULT_OWNER), owner)):
                    raise PermissionError("unexpected lifecycle log owner")
            finally:
                free(descriptor)
        else:
            check_acl(handle, directory)
        return handle
    except BaseException:
        close(handle)
        raise


def check_directory(path):
    handle = checked_handle(path, directory=True)
    try:
        if not stat.S_ISDIR(path.lstat().st_mode):
            raise ValueError("not a directory")
    finally:
        close(handle)


def private_directory(path):
    try:
        local(path.parent)
    except FileNotFoundError:
        private_directory(path.parent)
    local(path, missing=True)
    attrs = attributes()
    try:
        if not create_directory(str(path), c.byref(attrs)) and c.get_last_error() != 183:
            raise c.WinError(c.get_last_error())
    finally:
        free(attrs.descriptor)
    check_directory(path)
    return path


def private_file(path, mode="rb", *, exclusive=False):
    check_directory(path.parent)
    writing = mode != "rb"
    handle = checked_handle(path, mode=1 if exclusive else 4 if writing else 3)
    return regular_file(path, handle, mode)


def host_log(path):
    return regular_file(path, checked_handle(path, host_log=True), "rb")


def regular_file(path, handle, mode):
    writing = mode != "rb"
    try:
        fd = msvcrt.open_osfhandle(handle, os.O_BINARY | (os.O_RDWR if writing else os.O_RDONLY))
    except BaseException:
        close(handle)
        raise
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or not os.path.samestat(info, path.lstat()):
            raise ValueError("expected a single-link regular file")
        return os.fdopen(fd, mode, encoding=None if "b" in mode else "utf-8")
    except BaseException:
        os.close(fd)
        raise


def write_atomic(path, data):
    tmp = path.with_name(".new-" + secrets.token_hex(12))
    out = private_file(tmp, "w+b", exclusive=True)
    try:
        with out:
            out.write(data)
            out.flush()
            os.fsync(out.fileno())
        os.replace(tmp, path)
    finally:
        tmp.unlink(missing_ok=True)


def lock(file):
    file.seek(0)
    try:
        msvcrt.locking(file.fileno(), msvcrt.LK_NBLCK, 1)
    except OSError as error:
        if error.errno in (errno.EACCES, errno.EDEADLK, errno.EAGAIN):
            raise BlockingIOError("watcher already running") from None
        raise


def birth(pid):
    if type(pid) is not int or not 0 < pid <= 0xffffffff:
        return None
    process = open_process(0x101000, False, pid)  # SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION
    if not process:
        return None
    try:
        other = token_user(process)
        created, exited, system, user = (c.c_uint64() for _ in range(4))
        if (not equal(SID, PTR.from_buffer(other)) or _winapi.WaitForSingleObject(process, 0) != 258
                or not process_times(process, c.byref(created), c.byref(exited), c.byref(system), c.byref(user))):
            return None
        return str(created.value)
    except OSError:
        return None
    finally:
        close(process)


def live(peer, identity):
    instance, endpoint = peer.get("instance"), peer.get("sock")
    return (isinstance(identity, str) and re.fullmatch("p[0-9a-f]{16}", identity) and peer.get("id") == identity
            and isinstance(instance, str) and re.fullmatch("[0-9a-f]{16}", instance)
            and isinstance(endpoint, str) and re.fullmatch(
                re.escape(r"\\.\pipe\omp-peers-" + identity + "-" + instance + "-") + "[0-9a-f]{16}", endpoint)
            and isinstance(peer.get("birth"), str) and birth(peer.get("pid")) == peer["birth"])


def exchange(peer, request, remaining):
    """No impersonation, remote servers, PID reuse or unbounded synchronous reads."""
    def complete(op):
        try:
            while _winapi.WaitForSingleObject(op.event, max(1, min(50, int(remaining() * 1000)))) == 258:
                pass
            count, error = op.GetOverlappedResult(True)
            if error:
                raise c.WinError(error)
            return count
        except BaseException:
            op.cancel()
            op.GetOverlappedResult(True)
            raise

    remaining()
    if not live(peer, peer.get("id")):
        raise ConnectionError("invalid local peer")
    # FILE_FLAG_OVERLAPPED | SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION
    pipe = _winapi.CreateFile(peer["sock"], 0xc0000000, 0, 0, 3, 0x40110000, 0)
    try:
        server = DWORD()
        require(pipe_pid(pipe, c.byref(server)))
        if server.value != peer["pid"] or birth(server.value) != peer["birth"]:
            raise ConnectionError("peer identity mismatch")
        payload = json.dumps(request).encode() + b"\n"
        if complete(_winapi.WriteFile(pipe, payload, True)[0]) != len(payload):
            raise ConnectionError("short pipe write")
        data = bytearray()
        while b"\n" not in data:
            op, _ = _winapi.ReadFile(pipe, 65536, True)
            if not complete(op):
                raise ConnectionError("peer closed before acknowledgement")
            data.extend(op.getbuffer())
            if len(data) > 256 * 1024:
                raise ConnectionError("peer response too large")
        return data
    finally:
        close(pipe)
