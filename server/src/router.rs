use crate::*;
use protocol::{Operation, Request, Scope};
use service::{Backend, Sessions};

struct LibraryServer<'a> {
    host: &'a Host,
    session: String,
    device: String,
}

pub fn handle(
    h: &Host,
    method: &str,
    path: &str,
    query: Value,
    body: Value,
    session: String,
    device: String,
) -> Result {
    service::dispatch(
        &LibraryServer {
            host: h,
            session,
            device,
        },
        Request::new(method, path, &query, &body)?,
    )
}

impl Backend for LibraryServer<'_> {
    fn standalone(&self) -> bool {
        true
    }
    fn sessions(&self) -> &Sessions {
        &self.host.sessions
    }
    fn session(&self) -> &str {
        &self.session
    }
    fn device(&self) -> &str {
        &self.device
    }
    fn rate(&self, kind: &str, limit: usize, ms: i64) -> Result<()> {
        self.host.rate(&self.session, kind, limit, ms)
    }
    fn viewer(&self, r: &Request) -> Result {
        let auth = self.host.auth.lock();
        let q = r.selector();
        if matches!(r.op, Operation::PairInspect | Operation::PairApprove) {
            return auth
                .authorize(&self.session, &q, false)
                .or_else(|_| auth.authorize(&self.session, &q, true));
        }
        auth.authorize(&self.session, &q, r.access() == Scope::Manage)
    }
    fn party_label(&self, title: &Value, profile: i64) -> Option<String> {
        let f = self.host.index.get(id(&title["id"]))?;
        let p = self.host.profile(profile)?;
        if f["type"] != title["type"] || !index::allowed(&f, &p) {
            return None;
        }
        Some(f["label"].as_str()?.to_owned())
    }
    fn perform(&self, r: &Request, p: &Value) -> Result {
        use Operation::*;
        let h = self.host;
        let c = Context {
            h: h.clone(),
            method: r.method.into(),
            path: r.op.path().into(),
            p: p.clone(),
            query: r.query.clone(),
            body: r.body.clone(),
            input: r.input().clone(),
            session: self.session.clone(),
            device: self.device.clone(),
        };
        match r.op {
            Profiles => Ok(auth::list(h)),
            Unlock | PairInspect | PairApprove | ManageProfiles | Devices | CreateProfile
            | UpdateProfile | RevokeDevice | ScanProfiles => auth::route(&c),
            RemoteState => Ok(json!({"active":false,"pc":h.public_info()["name"]})),
            Sync | Wrapped | Activity | HideActivity => state::route(&c),
            AdminSettings | AdminStatus | AdminScan | AdminStop | AdminMarkers => admin::route(&c),
            Library | Title | Shelves | ShelfIndex | ShelfCollections | ShelfArtwork
            | BrowseShelf | ChangeShelf | ShelfFiles | ShelfQueue | MyList | Watched => {
                shelves::route(&c)
            }
            MusicLibrary | Lyrics | MusicCatalog | MusicDownloads | MusicDownload | CancelMusic
            | MusicStream | MusicPlayed | MusicListened | FavoriteSong | PinMusic
            | AddToPlaylist | PlaylistCover | CreatePlaylist | DeletePlaylist
            | DescribePlaylist | RenamePlaylist | PlaylistTracks => music::route(&c),
            Catalog | Discover | DiscoverMore | CatalogTitle | CatalogPerson | CatalogPeople
            | Credits | Logo | Saved | Ratings | Following | CatalogStatus | AutoCheck
            | CatalogDecision | RequestTitle | CatalogStream | CancelCatalogStream
            | CatalogStreamStatus | CatalogTrailer | Scores => catalog::route(&c),
            Play | PlayKeep | PlayNext | Preview | Subtitles | SelectSubtitle | Progress
            | Qualities | OfflineStart | Download | DownloadStatus | HoldDownload
            | CancelDownload | CancelPlay | Seek | Stop => playback::route(&c),
            _ => Err(Error::new(404, "Unknown endpoint")),
        }
    }
}
