//! The Node process's own limits.

/// `OPEN_MAX` of macOS's `<sys/syslimits.h>`, which the libc crate does not carry.
#[cfg(target_os = "macos")]
const OPEN_MAX: u64 = 10240;

/// Raise the soft limit on open files to the hard one, and return `(before, after)`.
///
/// launchd starts a service with a soft limit of 256, and every iPhone set up for network capture
/// holds its apps' connections open through this Node (ios_listener.rs), on top of Appium,
/// tunnels and streams. macOS refuses an unlimited soft limit (setrlimit(2), COMPATIBILITY), so
/// there it is capped at `kern.maxfilesperproc`, else `OPEN_MAX`. Never lowered.
#[cfg(unix)]
// `rlim_t` is not u64 on every unix.
#[allow(clippy::unnecessary_cast)]
pub fn raise_open_files_limit() -> std::io::Result<(u64, u64)> {
    let mut limit = libc::rlimit {
        rlim_cur: 0,
        rlim_max: 0,
    };
    // SAFETY: `limit` is a valid rlimit for the call to fill.
    if unsafe { libc::getrlimit(libc::RLIMIT_NOFILE, &mut limit) } != 0 {
        return Err(std::io::Error::last_os_error());
    }
    let before = limit.rlim_cur as u64;
    let wanted = ceiling(limit.rlim_max);
    if wanted > limit.rlim_cur {
        let raised = libc::rlimit {
            rlim_cur: wanted,
            rlim_max: limit.rlim_max,
        };
        // SAFETY: a valid rlimit, read back below.
        if unsafe { libc::setrlimit(libc::RLIMIT_NOFILE, &raised) } != 0 {
            return Err(std::io::Error::last_os_error());
        }
    }
    // SAFETY: as above.
    if unsafe { libc::getrlimit(libc::RLIMIT_NOFILE, &mut limit) } != 0 {
        return Err(std::io::Error::last_os_error());
    }
    Ok((before, limit.rlim_cur as u64))
}

/// The most the soft limit may be raised to under `hard`.
#[cfg(target_os = "macos")]
fn ceiling(hard: libc::rlim_t) -> libc::rlim_t {
    hard.min(max_files_per_process() as libc::rlim_t)
}

#[cfg(all(unix, not(target_os = "macos")))]
fn ceiling(hard: libc::rlim_t) -> libc::rlim_t {
    hard
}

/// `kern.maxfilesperproc`, or `OPEN_MAX` when it cannot be read.
#[cfg(target_os = "macos")]
fn max_files_per_process() -> u64 {
    let mut value: libc::c_int = 0;
    let mut size = std::mem::size_of::<libc::c_int>();
    // SAFETY: a NUL-terminated name, and an int-sized buffer whose size is passed.
    let read = unsafe {
        libc::sysctlbyname(
            c"kern.maxfilesperproc".as_ptr(),
            (&mut value as *mut libc::c_int).cast(),
            &mut size,
            std::ptr::null_mut(),
            0,
        )
    };
    if read == 0 && value > 0 {
        value as u64
    } else {
        OPEN_MAX
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    #[allow(clippy::unnecessary_cast)]
    fn hard_limit() -> libc::rlim_t {
        let mut limit = libc::rlimit {
            rlim_cur: 0,
            rlim_max: 0,
        };
        assert_eq!(
            unsafe { libc::getrlimit(libc::RLIMIT_NOFILE, &mut limit) },
            0
        );
        limit.rlim_max
    }

    #[test]
    #[allow(clippy::unnecessary_cast)]
    fn the_open_files_limit_is_raised_never_lowered() {
        let (before, after) = raise_open_files_limit().unwrap();
        assert!(after >= before, "{before} -> {after}");
        // Again: already at the most it can be.
        let (again_before, again_after) = raise_open_files_limit().unwrap();
        assert_eq!((again_before, again_after), (after, after));
        // launchd's 256 (a shell's `ulimit -Sn 256` alike) is raised to what the system allows.
        if before < ceiling(hard_limit()) as u64 {
            assert!(after > before, "{before} -> {after}");
        }
    }
}
