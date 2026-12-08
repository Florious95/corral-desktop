"""Privileged, one-shot ownership repair for the old Corral token path."""
import errno
import os
import pwd
import stat
import sys
from contextlib import ExitStack


class UnsafePath(Exception):
    pass


def require(condition):
    if not condition:
        raise UnsafePath


def mount_id(fd):
    with open(f'/proc/self/fdinfo/{fd}', encoding='ascii') as info:
        return next(line for line in info if line.startswith('mnt_id:'))


def repair(uid, gid, home):
    require(uid > 0 and os.geteuid() == 0)
    user = pwd.getpwuid(uid)
    require((user.pw_dir, user.pw_gid) == (home, gid) and home.startswith('/'))
    components = home[1:].split('/')
    require(all(part not in ('', '.', '..') for part in components))
    with ExitStack() as opened:
        def pin(path, parent=None, flags=os.O_RDONLY | os.O_DIRECTORY, optional=False):
            try:
                fd = os.open(path, flags | os.O_NOFOLLOW | os.O_CLOEXEC, dir_fd=parent)
            except FileNotFoundError:
                if optional:
                    return None
                raise
            opened.callback(os.close, fd)
            return fd

        home_fd = pin('/')
        for component in components:
            home_fd = pin(component, home_fd)
        require(os.fstat(home_fd).st_uid == uid)
        mount = mount_id(home_fd)

        def canonical(fd):
            meta = os.fstat(fd)
            require(mount_id(fd) == mount and meta.st_uid in (0, uid))
            if meta.st_uid == 0:
                require(meta.st_gid in (0, gid) and not meta.st_mode & 0o7000)
            return meta

        config = pin('.config', home_fd)
        config_meta = canonical(config)
        corral = pin('corral', config, optional=True)
        changes = []
        if corral is not None:
            corral_meta = canonical(corral)
            token = pin('token', corral, flags=os.O_PATH, optional=True)
            if token is not None:
                # O_PATH pins even a symlink without following it. Never open a
                # FIFO/device or change a root-owned file with another hardlink.
                token_meta = canonical(token)
                require(stat.S_ISREG(token_meta.st_mode) and token_meta.st_nlink == 1)
                if token_meta.st_uid == 0:
                    # The client accepts up to 256 token bytes plus CRLF.
                    require(token_meta.st_size <= 258)
                    # Reopen the validated inode, not the untrusted pathname.
                    file_fd = os.open(f'/proc/self/fd/{token}', os.O_RDONLY | os.O_CLOEXEC)
                    opened.callback(os.close, file_fd)
                    changes.append((file_fd, 0o600))
            if corral_meta.st_uid == 0:
                # No token is also recoverable, but not when this would adopt
                # an otherwise unidentified root-owned data directory.
                require(token is not None or not os.listdir(corral))
                changes.append((corral, 0o700))
        if config_meta.st_uid == 0 and (corral is None or not config_meta.st_mode & stat.S_IXOTH):
            # A root-owned .config is not ours to adopt unless it contains
            # nothing except the already-vetted Corral directory.
            require(set(os.listdir(config)) <= {'corral'})
            changes.append((config, 0o700))

        for fd, _ in changes:
            require(not {'system.posix_acl_access', 'system.posix_acl_default'} & set(os.listxattr(fd)))
        for fd, mode in changes:
            os.fchmod(fd, mode)
            os.fchown(fd, uid, gid)


try:
    repair(int(sys.argv[1]), int(sys.argv[2]), sys.argv[3])
except (UnsafePath, ValueError, KeyError):
    sys.exit(83)
except OSError as failure:
    sys.exit(83 if failure.errno in (errno.ELOOP, errno.ENOTDIR) else 1)
