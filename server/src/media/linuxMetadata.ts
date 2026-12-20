// Reuse the Linux runtime's Python 3. BusyBox cp lacks --attributes-only,
// and a destination's SELinux label belongs to its policy, not the source.
// User attributes and ACLs must round-trip, even for a cross-volume move.
export const linuxMetadataScript = String.raw`
import ctypes, errno, os, shutil, stat, sys

SYNTHETIC_FS = {0x4d44, 0x2011bab0, 0x6969, 0x517b, 0xff534d42, 0xfe534d42, 0x7366746e, 0x5346544e}

def is_synthetic_fs(fd):
    try:
        libc = ctypes.CDLL(None, use_errno=True)
        buf = (ctypes.c_byte * 256)()
        if libc.fstatfs(fd, buf) == 0:
            fs_type = ctypes.c_long.from_buffer(buf).value & 0xffffffff
            return fs_type in SYNTHETIC_FS
    except Exception:
        pass
    return False

def copy_xattr(src, dst, name):
    value = os.getxattr(src, name)
    os.setxattr(dst, name, value)
    if os.getxattr(dst, name) != value:
        raise OSError('copied attribute differs: ' + name)

def metadata(src, dst):
    st = os.fstat(src)
    try:
        names = os.listxattr(src)
    except OSError as e:
        if e.errno != errno.ENOTSUP:
            raise
        names = []
    regular_xattrs = []
    acl_xattrs = []
    for name in names:
        if name.startswith('security.'):
            continue
        if name.startswith('system.posix_acl_') or name == 'system.nfs4_acl':
            acl_xattrs.append(name)
        else:
            regular_xattrs.append(name)
    # Write user/other xattrs while dst is still writable (before fchmod may strip owner write).
    for name in regular_xattrs:
        copy_xattr(src, dst, name)
    mode = stat.S_IMODE(st.st_mode)
    try:
        os.fchmod(dst, mode)
    except OSError as e:
        if e.errno in (errno.ENOTSUP, errno.EPERM, errno.EACCES) and is_synthetic_fs(dst):
            pass
        elif e.errno not in (errno.ENOTSUP, errno.EPERM) or (os.fstat(dst).st_mode & ~mode & 0o666):
            raise
    # Apply POSIX/NFSv4 ACL xattrs after fchmod so fchmod does not alter ACL mask bits.
    for name in acl_xattrs:
        try:
            copy_xattr(src, dst, name)
        except OSError as e:
            if name == 'system.nfs4_acl' and e.errno in (errno.ENOTSUP, errno.EOPNOTSUPP):
                continue
            raise
    os.utime(dst, ns=(st.st_atime_ns, st.st_mtime_ns))

def copy_entry(src, dst, source_parent=None, target_parent=None):
    st = os.stat(src, dir_fd=source_parent, follow_symlinks=False)
    if stat.S_ISLNK(st.st_mode) and source_parent is not None:
        os.symlink(os.readlink(src, dir_fd=source_parent), dst, dir_fd=target_parent)
        return
    directory = stat.S_ISDIR(st.st_mode)
    if not directory and (not stat.S_ISREG(st.st_mode) or source_parent is None):
        raise OSError('unsupported file type')
    read_flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
    if directory:
        read_flags |= os.O_DIRECTORY
    source = os.open(src, read_flags, dir_fd=source_parent)
    try:
        if not os.path.samestat(st, os.fstat(source)):
            raise OSError('source changed')
        if directory:
            os.mkdir(dst, 0o700, dir_fd=target_parent)
            target = os.open(dst, read_flags, dir_fd=target_parent)
        else:
            target = os.open(dst, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600, dir_fd=target_parent)
        try:
            if directory:
                for name in os.listdir(source):
                    copy_entry(name, name, source, target)
            else:
                with os.fdopen(source, 'rb', closefd=False) as a, os.fdopen(target, 'wb', closefd=False) as b:
                    shutil.copyfileobj(a, b, 1024 * 1024)
            metadata(source, target)
        finally:
            os.close(target)
    finally:
        os.close(source)

if len(sys.argv) == 1:
    metadata(3, 4)
else:
    copy_entry(sys.argv[1], sys.argv[2])
`;
