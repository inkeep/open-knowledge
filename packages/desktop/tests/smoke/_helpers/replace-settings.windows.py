import ctypes
import sys
from ctypes.wintypes import BOOL, DWORD, HANDLE, LPCWSTR, LPVOID, WCHAR

DELETE = 0x10000
SHARE_READ_WRITE_DELETE = 0x7
OPEN_EXISTING = 3
FILE_RENAME_INFO_EX = 22
FILE_RENAME_REPLACE_IF_EXISTS = 0x1
FILE_RENAME_POSIX_SEMANTICS = 0x2

staged, target = sys.argv[1:]
name_bytes = len(target.encode("utf-16-le"))


class FileRenameInfo(ctypes.Structure):
    _fields_ = [
        ("Flags", DWORD),
        ("RootDirectory", HANDLE),
        ("FileNameLength", DWORD),
        ("FileName", WCHAR * (name_bytes // 2 + 1)),
    ]


kernel = ctypes.WinDLL("kernel32", use_last_error=True)
kernel.CreateFileW.argtypes = [LPCWSTR, DWORD, DWORD, LPVOID, DWORD, DWORD, HANDLE]
kernel.CreateFileW.restype = HANDLE
kernel.SetFileInformationByHandle.argtypes = [HANDLE, ctypes.c_int, LPVOID, DWORD]
kernel.SetFileInformationByHandle.restype = BOOL
kernel.CloseHandle.argtypes = [HANDLE]
kernel.CloseHandle.restype = BOOL

rename = FileRenameInfo(
    FILE_RENAME_REPLACE_IF_EXISTS | FILE_RENAME_POSIX_SEMANTICS, None, name_bytes, target
)
handle = kernel.CreateFileW(staged, DELETE, SHARE_READ_WRITE_DELETE, None, OPEN_EXISTING, 0, None)
if handle == HANDLE(-1).value:
    raise ctypes.WinError(ctypes.get_last_error())
try:
    if not kernel.SetFileInformationByHandle(
        handle, FILE_RENAME_INFO_EX, ctypes.byref(rename), ctypes.sizeof(rename)
    ):
        raise ctypes.WinError(ctypes.get_last_error())
finally:
    if not kernel.CloseHandle(handle):
        raise ctypes.WinError(ctypes.get_last_error())
