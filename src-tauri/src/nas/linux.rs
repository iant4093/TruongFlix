//! The kernel reports mount points even while the NAS is asleep. Avoid
//! stat'ing the network filesystem just to discover the share.
use super::ShareInfo;
use std::{
    path::Path,
    process::{Command, Stdio},
};

fn unescape(s: &str) -> String {
    s.replace("\\040", " ")
        .replace("\\011", "\t")
        .replace("\\012", "\n")
        .replace("\\134", "\\")
}

fn network_share(line: &str) -> Option<ShareInfo> {
    let (left, right) = line.split_once(" - ")?;
    let mount_point = unescape(left.split_whitespace().nth(4)?);
    let mut fields = right.split_whitespace();
    let fs = fields.next()?;
    let source = unescape(fields.next()?);
    let (kind, host, url) = match fs {
        "smb3" | "cifs" => {
            let (server, share) = source.strip_prefix("//")?.split_once('/')?;
            let server = server.rsplit('@').next()?;
            let mut url = tauri::Url::parse(&format!("smb://{server}/")).ok()?;
            url.set_path(share);
            ("smb", server, url.to_string())
        }
        "nfs" | "nfs4" => {
            let (server, export) = source.split_once(":/")?;
            let mut url = tauri::Url::parse(&format!("nfs://{server}/")).ok()?;
            url.set_path(export);
            ("nfs", server, url.to_string())
        }
        _ => return None,
    };
    Some(ShareInfo {
        mount_point,
        url,
        host: host.trim_matches(['[', ']']).to_string(),
        kind: kind.into(),
        mac: None,
    })
}

fn gvfs(path: &Path, root: &Path) -> Option<ShareInfo> {
    let folder = path
        .strip_prefix(root)
        .ok()?
        .components()
        .next()?
        .as_os_str()
        .to_str()?;
    let attrs = folder.strip_prefix("smb-share:")?;
    let field = |key: &str| attrs.split(',').find_map(|item| item.strip_prefix(key));
    let host = field("server=")?;
    let share = field("share=")?;
    if host.is_empty() || host.contains(['@', '/', '#', '?']) || share.is_empty() {
        return None;
    }
    let url = tauri::Url::parse(&format!("smb://{host}/{share}")).ok()?;
    Some(ShareInfo {
        mount_point: root.join(folder).to_string_lossy().into_owned(),
        url: url.to_string(),
        host: host.into(),
        kind: "smb".into(),
        mac: None,
    })
}

fn lookup(path: &Path, mounts: &str) -> Option<ShareInfo> {
    mounts
        .lines()
        .filter_map(network_share)
        .filter(|s| path.starts_with(&s.mount_point))
        .max_by_key(|s| s.mount_point.len())
}

pub fn share_for(path: &Path) -> Option<ShareInfo> {
    if let Some(info) = dirs::runtime_dir().and_then(|root| gvfs(path, &root.join("gvfs"))) {
        return Some(info);
    }
    lookup(path, &std::fs::read_to_string("/proc/self/mountinfo").ok()?)
}

pub fn ready(share: &ShareInfo) -> bool {
    let path = Path::new(&share.mount_point);
    // An unmounted /mnt/media directory may still exist on disk.
    share_for(path).is_some_and(|s| s.mount_point == share.mount_point && s.host == share.host)
        && path.is_dir()
}

pub fn mount(share: &ShareInfo) -> Result<(), String> {
    let path = Path::new(&share.mount_point);
    if !path.is_absolute()
        || path
            .components()
            .any(|c| matches!(c, std::path::Component::ParentDir))
    {
        return Err("Invalid mount point".into());
    }
    let mut cmd = if let Some(info) = dirs::runtime_dir().and_then(|r| gvfs(path, &r.join("gvfs")))
    {
        if info.url != share.url || info.host != share.host {
            return Err("Network share changed".into());
        }
        let mut cmd = Command::new("/usr/bin/gio");
        cmd.args(["mount", "--", &info.url]);
        cmd
    } else {
        // Only allow an existing user-mountable SMB/NFS entry. Never pass
        // credentials, a new mount source or mount options from the webview.
        let fstab = std::fs::read_to_string("/etc/fstab").unwrap_or_default();
        let known = fstab
            .lines()
            .filter(|l| !l.trim_start().starts_with('#'))
            .any(|line| {
                let mut fields = line.split_whitespace();
                let (Some(src), Some(dest), Some(kind)) =
                    (fields.next(), fields.next(), fields.next())
                else {
                    return false;
                };
                network_share(&format!("0 0 0:0 / {dest} - {kind} {src}")).is_some_and(|item| {
                    item.mount_point == share.mount_point
                        && item.host == share.host
                        && item.url == share.url
                })
            });
        if !known {
            return Err(format!(
                "Reconnect {} in Files or add a user-mountable entry to /etc/fstab.",
                share.mount_point
            ));
        }
        let mut cmd = Command::new("/usr/bin/mount");
        cmd.arg("--").arg(path);
        cmd
    };
    cmd.stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    let (mut child, _guard) = crate::process::spawn(&mut cmd).map_err(|e| e.to_string())?;
    let start = std::time::Instant::now();
    loop {
        if let Some(status) = child.try_wait().map_err(|e| e.to_string())? {
            if status.success() || ready(share) {
                return Ok(());
            }
            return Err(format!(
                "Couldn’t reconnect {}. Open it in Files to check your credentials.",
                share.mount_point
            ));
        }
        if start.elapsed().as_secs() >= 18 {
            let _ = child.kill();
            let _ = child.wait();
            return Err("Reconnecting the network share timed out".into());
        }
        std::thread::sleep(std::time::Duration::from_millis(100));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn handles_spaces_nested_mounts_and_ipv6_without_saving_credentials() {
        let mounts = "0 0 0:0 / /mnt/TV\\040Shows rw - cifs //user:pw@nas/TV\\040Shows rw\n1 1 0:1 / /mnt/TV\\040Shows/kids rw - nfs4 [fd00::4]:/shows rw";
        let tv = lookup(Path::new("/mnt/TV Shows/foo"), mounts).unwrap();
        assert_eq!(tv.host, "nas");
        assert_eq!(tv.url, "smb://nas/TV%20Shows");
        assert_eq!(
            lookup(Path::new("/mnt/TV Shows/kids/movie"), mounts)
                .unwrap()
                .host,
            "fd00::4"
        );
        assert!(lookup(Path::new("/mnt/TV Shows2"), mounts).is_none());
    }

    #[test]
    fn recognizes_desktop_files_mounts() {
        let info = gvfs(
            Path::new("/run/user/1/gvfs/smb-share:server=nas,share=movies/HD"),
            Path::new("/run/user/1/gvfs"),
        )
        .unwrap();
        assert_eq!(info.url, "smb://nas/movies");
    }
}
