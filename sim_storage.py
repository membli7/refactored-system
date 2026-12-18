"""Owner-only storage for the synthetic simulator."""
import os
import stat
import tempfile
from pathlib import Path


def _windows_acl(path, directory):
    import ctypes
    from ctypes import wintypes

    api = ctypes.WinDLL("advapi32", use_last_error=True)
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    descriptor = ctypes.c_void_p()
    # Protected DACL. OWNER RIGHTS gets full control, inherited by children.
    sddl = "D:P(A;OICI;FA;;;OW)" if directory else "D:P(A;;FA;;;OW)"
    if not api.ConvertStringSecurityDescriptorToSecurityDescriptorW(
            sddl, 1, ctypes.byref(descriptor), None):
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        if not api.SetFileSecurityW(str(path), wintypes.DWORD(0x80000004), descriptor):
            raise ctypes.WinError(ctypes.get_last_error())
    finally:
        kernel.LocalFree(descriptor)


def protect(path, directory=False):
    info = path.lstat()
    valid = stat.S_ISDIR(info.st_mode) if directory else (
        stat.S_ISREG(info.st_mode) and info.st_nlink == 1)
    if not valid or getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT:
        raise PermissionError(f"Unsafe simulator path: {path}")
    if os.name == "nt":
        _windows_acl(path, directory)
    else:
        if info.st_uid != os.geteuid():
            raise PermissionError(f"Unexpected owner: {path}")
        path.chmod(0o700 if directory else 0o600)


def private_dir(path):
    path.mkdir(mode=0o700, parents=True, exist_ok=True)
    protect(path, directory=True)


def private_file(path):
    try:
        fd = os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
    except FileExistsError:
        pass
    else:
        os.close(fd)
    protect(path)


def atomic_write(path, data):
    fd, name = tempfile.mkstemp(dir=path.parent, prefix=".aegis-")
    tmp = Path(name)
    try:
        with os.fdopen(fd, "wb") as out:
            protect(tmp)
            out.write(data)
        tmp.replace(path)
    finally:
        tmp.unlink(missing_ok=True)
