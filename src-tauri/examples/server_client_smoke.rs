//! Runs the same server window as the desktop app against CI's loopback server.
fn main() {
    if std::env::var_os("TF_HOST_SMOKE_URL").is_some() {
        truongflix_lib::desktop_host_smoke();
    } else {
        truongflix_lib::server_client_smoke();
    }
}
