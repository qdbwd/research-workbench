"""只读的单阶段入口。收紧内核权限后只运行本阶段已核对摘要的一个脚本。"""

import ctypes as C
import errno
import hashlib
import hmac
import os
import platform
import resource
import runpy
import sys
from pathlib import Path

# Linux UAPI <linux/landlock.h>：要求 ABI 6+ 的信号域，避免并发槽/同 UID 服务互扰。
WRITE, READ, LIST = 2, 4, 8
REMOVE_FILE, MAKE_REG, MAKE_SYM, TRUNCATE = 1 << 5, 1 << 8, 1 << 12, 1 << 14
LANDLOCK_CREATE_RULESET_VERSION = LANDLOCK_RULE_PATH_BENEATH = 1
CREATE, ADD_RULE, RESTRICT_SELF = 444, 445, 446
LIBC = C.CDLL(None, use_errno=True)
# syscall(long, ...) 只声明固定参数，其余实参按内核字宽显式传递，不靠 ctypes 猜测。
LIBC.syscall.restype = C.c_long
LIBC.syscall.argtypes = [C.c_long]
LIBC.prctl.restype = C.c_int
LIBC.prctl.argtypes = [C.c_int, C.c_ulong, C.c_ulong, C.c_ulong, C.c_ulong]
STAGES = {
    "experiment": ("code/experiment.py", ".scratch_exp"),
    "verifier": ("judge/verifier.py", ".scratch_ver"),
}


class Ruleset(C.Structure):
    _fields_ = [("fs", C.c_uint64), ("net", C.c_uint64), ("scoped", C.c_uint64)]


class PathRule(C.Structure):
    _pack_ = 1
    _fields_ = [("access", C.c_uint64), ("fd", C.c_int)]


def checked(result: int) -> int:
    if result < 0:
        raise OSError(C.get_errno(), "沙箱内核限制不可用，拒绝执行")
    return result


def landlock_abi() -> int:
    if platform.machine() not in {"x86_64", "aarch64"}:
        raise RuntimeError("当前架构不受支持")
    return checked(LIBC.syscall(
        CREATE, C.c_void_p(), C.c_size_t(0), C.c_ulong(LANDLOCK_CREATE_RULESET_VERSION),
    ))


def _readonly_library_dirs() -> list[str]:
    """只读运行库与当前解释器标准库目录；标准容器内与 /usr/local/lib 重合，不扩大授权面。"""
    base = (
        "/usr/local/lib",
        "/usr/lib",
        "/usr/share/fonts",
        "/usr/share/fontconfig",
        "/usr/share/zoneinfo",
        "/etc/fonts",
    )
    paths = [path for path in base if os.path.isdir(path)]
    resolved = [Path(path).resolve() for path in paths]
    extras = []
    if sys.base_prefix and os.path.isabs(sys.base_prefix):
        extras.append((Path(sys.base_prefix) / "lib").resolve())
    os_file = getattr(os, "__file__", None)
    if os_file and os.path.isabs(os_file):
        extras.append(Path(os_file).resolve().parent)
    for candidate in extras:
        if candidate == Path("/") or not candidate.is_dir():
            continue
        if any(candidate == existing or candidate.is_relative_to(existing) for existing in resolved):
            continue
        resolved.append(candidate)
        paths.append(str(candidate))
    return paths


def restrict_files(stage: str) -> None:
    if landlock_abi() < 6:
        raise RuntimeError("需要 Linux Landlock ABI 6 或以上")
    script, scratch = STAGES[stage]
    # 拦截 ABI 6 全部文件操作、TCP bind/connect，隔离抽象 Unix 套接字和信号域。
    rules = Ruleset((1 << 16) - 1, 3, 3)
    fd = checked(LIBC.syscall(CREATE, C.byref(rules), C.c_size_t(C.sizeof(rules)), C.c_ulong(0)))

    def grant(path: str, access: int):
        directory = os.open(path, os.O_PATH | os.O_CLOEXEC)
        try:
            rule = PathRule(access, directory)
            checked(LIBC.syscall(
                ADD_RULE, C.c_long(fd), C.c_long(LANDLOCK_RULE_PATH_BENEATH),
                C.byref(rule), C.c_ulong(0),
            ))
        finally:
            os.close(directory)

    try:
        # 只读运行库/字体，不授权工作根目录、/proc、共享 /tmp 或其他任务的文件。
        for path in _readonly_library_dirs():
            grant(path, READ | LIST)
        for path in ("/etc/ld.so.cache", "/etc/localtime", "/dev/urandom", "/dev/random"):
            if os.path.exists(path):
                grant(path, READ)
        grant("/dev/null", READ | WRITE)
        grant(str(Path(script).parent), READ | LIST)
        grant("input", READ | LIST)
        # 父目录只放服务端生成的别名。内核只授权本阶段的目标目录。
        if Path("assets").is_dir():
            grant("assets", LIST)
            for alias in Path("assets").iterdir():
                grant(str(alias), READ | LIST)
        flat = READ | LIST | WRITE | MAKE_REG | REMOVE_FILE | TRUNCATE
        grant(scratch, flat)
        if stage == "experiment":
            grant("work", flat | MAKE_SYM)
        else:
            grant("judge_input", READ | LIST)
            grant("work", READ | LIST)
            grant("out", flat | MAKE_SYM)
        checked(LIBC.syscall(RESTRICT_SELF, C.c_long(fd), C.c_ulong(0)))
    finally:
        os.close(fd)


def load_seccomp():
    """探活与子进程使用同一动态库和函数签名；缺少必要符号也视为不可用。"""
    lib = C.CDLL("libseccomp.so.2", use_errno=True)
    lib.seccomp_init.restype = C.c_void_p
    lib.seccomp_init.argtypes = [C.c_uint32]
    lib.seccomp_syscall_resolve_name.restype = C.c_int
    lib.seccomp_syscall_resolve_name.argtypes = [C.c_char_p]
    lib.seccomp_rule_add.restype = C.c_int
    # 最后一个固定参数是比较条件个数，本策略为 0，不传后续可变参数。
    lib.seccomp_rule_add.argtypes = [C.c_void_p, C.c_uint32, C.c_int, C.c_uint]
    lib.seccomp_load.restype = C.c_int
    lib.seccomp_load.argtypes = [C.c_void_p]
    lib.seccomp_release.restype = None
    lib.seccomp_release.argtypes = [C.c_void_p]
    return lib


def restrict_process() -> None:
    # Landlock 不拦 chmod，额外阻止同 UID 改权限、脱离监管进程组及新建网络套接字。
    lib = load_seccomp()
    context = lib.seccomp_init(0x7FFF0000)  # SCMP_ACT_ALLOW
    if not context:
        raise RuntimeError("无法初始化沙箱系统调用限制")
    try:
        denied = 0x00050000 | errno.EPERM  # SCMP_ACT_ERRNO
        for name in (b"chmod", b"fchmod", b"fchmodat", b"fchmodat2", b"setsid", b"setpgid",
                     b"socket", b"socketpair", b"ptrace", b"process_vm_readv", b"process_vm_writev",
                     b"pidfd_getfd", b"io_uring_setup"):
            number = lib.seccomp_syscall_resolve_name(name)
            if number == -1:
                raise RuntimeError("系统调用限制不可用")
            checked(lib.seccomp_rule_add(context, denied, number, 0))
        checked(lib.seccomp_load(context))
    finally:
        lib.seccomp_release(context)


def main():
    stage, digest = sys.argv[1:]
    script, scratch = STAGES[stage]
    checked(LIBC.prctl(38, 1, 0, 0, 0))  # PR_SET_NO_NEW_PRIVS
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    resource.setrlimit(resource.RLIMIT_FSIZE, (4 << 20, 4 << 20))
    restrict_process()
    restrict_files(stage)
    if not hmac.compare_digest(hashlib.sha256(Path(script).read_bytes()).hexdigest(), digest):
        raise ValueError("阶段脚本摘要不匹配")
    # 不将当前目录、实验代码或交换目录插入 sys.path；两阶段不共享解释器与缓存。
    os.environ["TMPDIR"] = os.environ["MPLCONFIGDIR"] = str(Path(scratch).resolve())
    if stage == "experiment":
        sys.path.append(str(Path("code").resolve()))
    sys.argv = [script]
    runpy.run_path(script, run_name="__main__")


if __name__ == "__main__":
    main()
