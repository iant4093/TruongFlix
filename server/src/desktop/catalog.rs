//! The desktop keeps its own provider credentials, jobs and offline data.
use super::*;
use crate::{catalog as video, music::store};

struct Store<'a> {
    shell: &'a dyn Shell,
    market: String,
    pending: &'a video::Pending,
}

impl store::Provider for Store<'_> {
    fn market(&self) -> &str {
        &self.market
    }
    fn pending(&self) -> &video::Pending {
        self.pending
    }
    fn load(&self, url: url::Url, _refresh: bool, seconds: u64) -> Result {
        self.shell.music_request(url.as_str(), seconds)
    }
}

pub(super) fn handle(h: &Running<'_>, r: &Request, p: &Value) -> Result {
    let input = r.input();
    if r.op == Operation::MusicCatalog {
        require(
            p["maturity"] == "all",
            403,
            "Music discovery is unavailable for this profile.",
        )?;
        h.rate("music-catalog", 80, 60_000)?;
        // Copy the app locale before starting any network work. Never accept a
        // replacement hostname or store URL from a paired browser.
        let market = h.core.settings.read()["musicCountry"]
            .as_str()
            .filter(|s| s.len() == 2 && s.bytes().all(|b| b.is_ascii_lowercase()))
            .unwrap_or("us")
            .to_owned();
        let provider = Store {
            shell: h.shell,
            market,
            pending: &h.core.music_pending,
        };
        return store::discover(&provider, input);
    }
    require(
        p["maturity"] == "all",
        403,
        "Catalog unavailable for this profile",
    )?;
    let invoke = |input: Value| h.shell.invoke(r.op, id(&p["id"]), r.method, &input);
    match r.op {
        Operation::Catalog => {
            let query = video::browse_query(input)?;
            Ok(video::browse_page(invoke(json!(query))?))
        }
        Operation::CatalogTitle => {
            let kind = video::kind_of(&input["kind"])?;
            let tmdb = video::id_of(&input["id"])?;
            let mut query = json!({"kind":kind, "id":tmdb});
            if kind == "tv" && !input["season"].is_null() {
                query["season"] = json!(video::id_of(&input["season"])?);
            }
            let mut data = invoke(query)?;
            check(data.is_object())?;
            let available = video::availability(kind, &data["detail"], &data);
            data["complete"] = json!(available.complete);
            data["upcoming"] = json!(available.upcoming);
            Ok(data)
        }
        _ => Err(Error::status(404)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Default)]
    struct App {
        requests: Mutex<Vec<(String, u64)>>,
        actions: Mutex<Vec<Value>>,
    }

    impl Shell for App {
        fn active(&self) -> bool {
            true
        }
        fn music_request(&self, url: &str, seconds: u64) -> Result {
            self.requests.lock().push((url.into(), seconds));
            if url.starts_with("https://rss.marketingtools.apple.com/") {
                return Ok(
                    json!({"feed":{"results":[{"id":"21","name":"Sky","artistName":"Clouds","url":"https://music.apple.com/jp/album/sky/42?i=21"}]}}),
                );
            }
            if url.starts_with("https://music.apple.com/") {
                return Ok(json!("https://example.test/photo"));
            }
            Ok(json!({"results":[
                {"wrapperType":"collection","collectionId":42,"collectionName":"Sky","artistName":"Clouds","artistId":12,"trackCount":8},
                {"wrapperType":"track","kind":"song","trackId":21,"trackNumber":1,"trackName":"Sky","artistName":"Clouds"}
            ]}))
        }
        fn invoke(&self, op: Operation, viewer: i64, method: &str, input: &Value) -> Result {
            assert_eq!((viewer, method), (1, "GET"));
            self.actions.lock().push(input.clone());
            match op {
                Operation::Catalog => Ok(
                    json!({"items":[{"title":"Blue","poster":"/art"},{"title":"Missing artwork"}]}),
                ),
                Operation::CatalogTitle => Ok(
                    json!({"detail":{"releaseDate":"2999-01-01"},"complete":true,"episodes":[
                        {"episode_number":1,"air_date":"2000-01-01"},
                        {"episode_number":2,"air_date":"2000-01-01","airTime":4102444800000_i64},
                        {"episode_number":3,"air_date":null}
                    ]}),
                ),
                _ => panic!("Unexpected webview action: {op:?}"),
            }
        }
    }

    fn fixture() -> Result<(tempfile::TempDir, Desktop)> {
        let temp = tempfile::tempdir()?;
        let file = temp.path().join("truongflix.db");
        Connection::open(&file)?.execute_batch(
            "CREATE TABLE profiles(id INTEGER PRIMARY KEY, maturity TEXT, pin TEXT);
            INSERT INTO profiles VALUES(1,'all',''),(2,'kids',''),(3,'all','locked');",
        )?;
        let core = Desktop::open(&file)?;
        core.configure(json!({"musicCountry":"ca"}), &Value::Null)?;
        Ok((temp, core))
    }

    #[test]
    fn catalog_fetches_only_bounded_music_sources_for_unlocked_adults() -> Result<()> {
        let (_dir, core) = fixture()?;
        let app = App::default();
        let read = |q: Value| {
            core.dispatch(
                &app,
                "phone",
                "device",
                Request::new("GET", "/music/catalog", &q, &json!({}))?,
            )
        };
        for profile in [2, 3] {
            assert_eq!(
                read(json!({"profile":profile,"view":"more","q":"albums:fr"}))
                    .unwrap_err()
                    .status,
                403
            );
        }
        for source in [
            "songs:invalid",
            "artists:12,34&entity=song",
            "artists:1,2,3,4,5,6,7,8,9",
        ] {
            assert_eq!(
                read(json!({"profile":1,"view":"more","q":source}))
                    .unwrap_err()
                    .status,
                400
            );
        }
        assert_eq!(
            read(json!({"profile":1,"view":"photo","id":"../1"}))
                .unwrap_err()
                .status,
            400
        );
        assert!(app.requests.lock().is_empty());
        let batch = read(json!({"profile":1,"view":"more","q":"songs:jp"}))?;
        assert_eq!(batch["songs"][0]["market"], "jp");
        assert_eq!(batch["songs"][0]["albumId"], "42");
        let batch = read(json!({"profile":1,"view":"more","q":"artists:12,34"}))?;
        assert_eq!(batch["albums"][0]["id"], "42");
        let result =
            read(json!({"profile":1,"view":"search-more","q":" Clouds & sky ","country":"fr"}))?;
        assert_eq!(result["songs"][0]["id"], "21");
        assert_eq!(
            read(json!({"profile":1,"view":"album","id":"42"}))?["id"],
            "itunes:42"
        );
        assert_eq!(
            read(json!({"profile":1,"view":"artist","q":"Clouds","id":"12"}))?["albums"][0]["id"],
            "42"
        );
        assert_eq!(
            read(json!({"profile":1,"view":"artist-albums","q":"Clouds"}))?[0]["id"],
            "42"
        );
        assert_eq!(
            read(json!({"profile":1,"view":"photo","id":"12"}))?,
            "https://example.test/photo"
        );
        for view in ["songs", "albums", "pool"] {
            assert_eq!(read(json!({"profile":1,"view":view}))?[0]["id"], "21");
        }
        // A locally opened desktop window uses the same provider even with
        // browser access disabled, and cannot browse a restricted profile.
        let local = |profile| {
            core.dispatch(
                &app,
                LOCAL,
                "desktop",
                Request::new(
                    "GET",
                    "/music/catalog",
                    &json!({"profile":profile,"view":"search","q":"Clouds"}),
                    &json!({}),
                )?,
            )
        };
        assert_eq!(local(1)?["artists"][0]["name"], "Clouds");
        assert_eq!(local(2).unwrap_err().status, 403);
        let requests = app.requests.lock();
        assert!(requests
            .iter()
            .any(|(url, s)| url.ends_with("/ca/music/most-played/100/albums.json") && *s == 8));
        assert!(requests
            .iter()
            .any(|(url, s)| url.ends_with("/au/music/most-played/100/albums.json") && *s == 4));
        for entity in ["album", "song"] {
            let expected = format!("https://itunes.apple.com/search?term=Clouds%20%26%20sky&media=music&entity={entity}&limit=200&country=ca");
            assert!(requests.contains(&(expected, 12)));
        }
        assert!(app.actions.lock().is_empty());
        Ok(())
    }

    #[test]
    fn desktop_validates_before_provider_calls_and_shares_release_visibility() -> Result<()> {
        let (_dir, core) = fixture()?;
        let app = App::default();
        let get = |path, query: Value| {
            core.dispatch(
                &app,
                "phone",
                "device",
                Request::new("GET", path, &query, &json!({}))?,
            )
        };
        assert_eq!(
            get(
                "/catalog",
                json!({"profile":1,"kind":"movie","genre":"News"})
            )
            .unwrap_err()
            .status,
            400
        );
        assert_eq!(
            get("/catalog/title", json!({"profile":2,"kind":"tv","id":1}))
                .unwrap_err()
                .status,
            403
        );
        assert_eq!(
            get(
                "/catalog/title",
                json!({"profile":1,"kind":"tv","id":1,"season":"0"})
            )
            .unwrap_err()
            .status,
            400
        );
        assert!(app.actions.lock().is_empty());
        let page = get(
            "/catalog",
            json!({"profile":"1","kind":"tv","q":" sample ","similar":"999","key":"private","url":"untrusted","genre":"News","limited":"1"}),
        )?;
        assert_eq!(page["items"].as_array().unwrap().len(), 1);
        assert_eq!(
            app.actions.lock()[0],
            json!({"kind":"tv","q":"sample","list":"trending","page":1,"similar":null,"filters":{"genre":"News","limited":true}})
        );
        let title = get(
            "/catalog/title",
            json!({"profile":"1","id":"60","kind":"tv","season":"2"}),
        )?;
        assert_eq!(
            app.actions.lock()[1],
            json!({"kind":"tv","id":60,"season":2})
        );
        assert_eq!(title["episodes"].as_array().unwrap().len(), 3);
        assert_eq!(title["episodes"][1]["airTime"], 4102444800000_i64);
        assert!(title["episodes"][2]["air_date"].is_null());
        assert_eq!(title["complete"], false);
        assert_eq!(title["upcoming"], false);
        assert_eq!(
            get(
                "/catalog/title",
                json!({"profile":1,"id":60,"kind":"movie"})
            )?["upcoming"],
            true
        );
        Ok(())
    }
}
