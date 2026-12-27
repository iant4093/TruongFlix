//! The signed-in API surface. Both transports use this table for dispatch,
//! authorization scope, and the TypeScript client's request paths.
use crate::*;

/// A compatibility player's random, per-origin installation label. Never used
/// for authorization. Only a newly authorized sign-in can replace an old one.
pub fn tv_installation(device: &str, value: &str) -> Option<String> {
    (matches!(device, "Android TV" | "Fire TV")
        && value.len() == 32
        && value.bytes().all(|b| b.is_ascii_hexdigit()))
    .then(|| value.to_ascii_lowercase())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Method {
    Read,
    Write,
    Both,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Scope {
    Session,
    Viewer,
    Manage,
}

macro_rules! api {
    ($($op:ident, $method:ident, $scope:ident, $path:literal;)+)=>{
        #[derive(Debug,Clone,Copy,PartialEq,Eq,serde::Serialize)]
        pub enum Operation {$($op,)+}
        impl Operation{
            pub const ALL:&[Self]=&[$(Self::$op,)+];
            pub fn path(self)->&'static str{match self{$(Self::$op=>$path,)+}}
            pub fn method(self)->Method{match self{$(Self::$op=>Method::$method,)+}}
            fn scope(self)->Scope{match self{$(Self::$op=>Scope::$scope,)+}}
            pub fn parse(method:&str,path:&str)->Result<Self>{
                let op=match path{$($path=>Self::$op,)+ _=>return Err(Error::new(404,"Unknown endpoint"))};
                match (method,op.method()){
                    ("GET",Method::Read|Method::Both)|("POST",Method::Write|Method::Both)=>Ok(op),
                    ("GET",_)=>Err(Error::new(404,"Unknown endpoint")),
                    _=>Err(Error::new(405,"Invalid method"))
                }
            }
        }
    }
}
api! {
    Profiles, Read, Session, "/profiles";
    Unlock, Write, Session, "/unlock";
    PairApprove, Write, Viewer, "/pair/approve";
    PairInspect, Write, Viewer, "/pair/inspect";
    ManageProfiles, Read, Manage, "/profiles/manage";
    Devices, Read, Manage, "/profiles/devices";
    CreateProfile, Write, Manage, "/profiles/create";
    UpdateProfile, Write, Manage, "/profiles/update";
    RevokeDevice, Write, Manage, "/profiles/revoke";
    ScanProfiles, Write, Manage, "/profiles/scan";
    ProfileAccess, Read, Viewer, "/profile/access";
    Library, Read, Viewer, "/library";
    Title, Read, Viewer, "/title";
    Activity, Read, Viewer, "/activity";
    Wrapped, Read, Viewer, "/wrapped";
    HideActivity, Write, Viewer, "/activity/hide";
    Sync, Both, Viewer, "/sync";
    Tv, Write, Viewer, "/tv";
    Shelves, Read, Viewer, "/shelves";
    ShelfIndex, Read, Viewer, "/shelves/index";
    ShelfCollections, Read, Viewer, "/shelves/collections";
    ShelfArtwork, Read, Viewer, "/shelves/artwork";
    BrowseShelf, Write, Viewer, "/shelves/browse";
    ChangeShelf, Write, Viewer, "/shelves/change";
    ShelfFiles, Write, Viewer, "/shelves/files";
    ShelfQueue, Write, Viewer, "/shelves/queue";
    MyList, Write, Viewer, "/mylist";
    Watched, Write, Viewer, "/watched";
    Qualities, Read, Viewer, "/qualities";
    Play, Write, Viewer, "/play";
    PlayKeep, Write, Viewer, "/play/keep";
    PlayNext, Write, Viewer, "/play/next";
    Preview, Write, Viewer, "/play/preview";
    Subtitles, Write, Viewer, "/play/subtitles";
    SelectSubtitle, Write, Viewer, "/play/subtitles/select";
    Progress, Write, Viewer, "/progress";
    OfflineStart, Write, Viewer, "/offline/start";
    Download, Write, Viewer, "/download";
    DownloadStatus, Read, Session, "/download/status";
    HoldDownload, Write, Session, "/download/hold";
    CancelDownload, Write, Session, "/download/cancel";
    CancelPlay, Write, Session, "/play/cancel";
    Seek, Write, Session, "/seek";
    Stop, Write, Session, "/stop";
    SyncPlayer, Write, Viewer, "/players/sync";
    Players, Write, Viewer, "/players/list";
    SendPlayer, Write, Viewer, "/players/send";
    PlayerResult, Write, Viewer, "/players/result";
    Rooms, Read, Viewer, "/together/rooms";
    CreateRoom, Write, Viewer, "/together/create";
    JoinRoom, Write, Viewer, "/together/join";
    PollRoom, Write, Session, "/together/poll";
    ReportRoom, Write, Session, "/together/report";
    LeaveRoom, Write, Session, "/together/leave";
    AdminSettings, Write, Manage, "/admin/settings";
    AdminStatus, Write, Viewer, "/admin/status";
    AdminScan, Write, Viewer, "/admin/scan";
    AdminStop, Write, Viewer, "/admin/stop";
    AdminMarkers, Write, Viewer, "/admin/markers";
    Scores, Read, Viewer, "/scores";
    Catalog, Read, Viewer, "/catalog";
    Discover, Read, Viewer, "/catalog/discover";
    DiscoverMore, Read, Viewer, "/catalog/discover/more";
    CatalogTitle, Read, Viewer, "/catalog/title";
    CatalogPerson, Read, Viewer, "/catalog/person";
    CatalogPeople, Read, Viewer, "/catalog/people";
    Credits, Read, Viewer, "/catalog/credits";
    Logo, Read, Viewer, "/catalog/logo";
    Saved, Both, Viewer, "/catalog/saved";
    Ratings, Both, Viewer, "/catalog/ratings";
    Following, Both, Viewer, "/catalog/following";
    CatalogStatus, Read, Viewer, "/catalog/status";
    AutoCheck, Write, Viewer, "/catalog/auto-check";
    CatalogDecision, Write, Viewer, "/catalog/decision";
    RequestTitle, Write, Viewer, "/catalog/request";
    CatalogStream, Write, Viewer, "/catalog/stream";
    CancelCatalogStream, Write, Viewer, "/catalog/stream/cancel";
    CatalogStreamStatus, Write, Viewer, "/catalog/stream/status";
    CatalogTrailer, Write, Viewer, "/catalog/trailer";
    Verification, Write, Viewer, "/catalog/verification";
    MusicLibrary, Read, Viewer, "/music/library";
    Lyrics, Read, Viewer, "/music/lyrics";
    MusicCatalog, Read, Viewer, "/music/catalog";
    MusicDownloads, Read, Viewer, "/music/downloads";
    CheckMusicArt, Read, Viewer, "/music/private-cover-check";
    MusicDownload, Write, Viewer, "/music/download";
    CancelMusic, Write, Viewer, "/music/cancel";
    MusicStream, Write, Viewer, "/music/stream";
    MusicPlayed, Write, Viewer, "/music/played";
    MusicListened, Write, Viewer, "/music/listened";
    FavoriteSong, Write, Viewer, "/music/favourite";
    PinMusic, Write, Viewer, "/music/pin";
    AddToPlaylist, Write, Viewer, "/music/playlists/add";
    PlaylistCover, Write, Viewer, "/music/playlists/cover";
    CreatePlaylist, Write, Viewer, "/music/playlists/create";
    DeletePlaylist, Write, Viewer, "/music/playlists/delete";
    DescribePlaylist, Write, Viewer, "/music/playlists/description";
    RenamePlaylist, Write, Viewer, "/music/playlists/rename";
    PlaylistTracks, Write, Viewer, "/music/playlists/tracks";
    RemoteState, Read, Viewer, "/remote/state";
    RemoteCommand, Write, Viewer, "/remote/command";
    PlayOnPc, Write, Viewer, "/remote/play";
    Live, Read, Viewer, "/live";
    LiveFavorite, Write, Viewer, "/live/favorite";
    LivePc, Write, Viewer, "/live/pc";
    LiveProgress, Write, Viewer, "/live/progress";
    LiveWatch, Write, Viewer, "/live/watch";
}
impl Operation {
    pub fn access(self, input: &Value) -> Scope {
        match self {
            Self::ReportRoom if input["action"] == "title" => Scope::Viewer,
            _ => self.scope(),
        }
    }
    pub fn timeout_secs(self) -> u64 {
        match self {
            Self::Play
            | Self::PlayNext
            | Self::CatalogTrailer
            | Self::MusicDownload
            | Self::Download
            | Self::PlayOnPc
            | Self::LivePc => 180,
            Self::CatalogStream | Self::Tv => 330,
            _ => 20,
        }
    }
}
pub fn body_limit(path: &str) -> usize {
    if path == Operation::PlaylistCover.path() {
        3_000_000
    } else {
        1_024_000
    }
}

pub struct Request<'a> {
    pub op: Operation,
    pub method: &'a str,
    pub query: &'a Value,
    pub body: &'a Value,
}
impl<'a> Request<'a> {
    pub fn new(method: &'a str, path: &str, query: &'a Value, body: &'a Value) -> Result<Self> {
        let op = Operation::parse(method, path)?;
        check(query.is_object() && body.is_object())?;
        // A request may carry a selector in either place (older desktop
        // clients), but conflicting credentials must never be combined.
        if method == "POST" {
            for key in ["key", "profile"] {
                if let (Some(a), Some(b)) = (query.get(key), body.get(key)) {
                    check(a == b || (key == "profile" && id(a) > 0 && id(a) == id(b)))?;
                }
            }
        }
        Ok(Self {
            op,
            method,
            query,
            body,
        })
    }
    pub fn input(&self) -> &Value {
        if self.method == "GET" {
            self.query
        } else {
            self.body
        }
    }
    pub fn access(&self) -> Scope {
        self.op.access(self.input())
    }
    pub fn selector(&self) -> Value {
        let select = |k: &str| self.input().get(k).unwrap_or(&self.query[k]).clone();
        json!({"profile":select("profile"),"key":select("key")})
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_registered_operations_and_verbs_can_reach_the_host() {
        let mut seen = std::collections::BTreeSet::new();
        for &op in Operation::ALL {
            assert!(seen.insert(op.path()));
            assert_eq!(
                Operation::parse("GET", op.path()).ok(),
                (op.method() != Method::Write).then_some(op)
            );
            assert_eq!(
                Operation::parse("POST", op.path()).ok(),
                (op.method() != Method::Read).then_some(op)
            );
            assert!(Operation::parse("PUT", op.path()).is_err());
        }
        assert!(Request::new(
            "POST",
            "/players/send",
            &json!({"profile":"1"}),
            &json!({"profile":2})
        )
        .is_err());
        assert!(Operation::parse("POST", "/tv/private").is_err());
        assert_eq!(
            Operation::ReportRoom.access(&json!({"action":"title"})),
            Scope::Viewer
        );
        assert_eq!(Operation::PollRoom.access(&json!({})), Scope::Session);
    }
}
