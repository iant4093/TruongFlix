use super::*;
fn time(seconds: &Value) -> String {
    let minutes = (num(seconds) / 60.).round() as i64;
    if minutes < 60 {
        format!("{minutes} min")
    } else {
        format!("{}h {}m", minutes / 60, minutes % 60)
    }
}
fn detail(label: impl Into<String>, info: impl Into<String>) -> Value {
    json!({"label":label.into(),"info":info.into()})
}
fn ranked(rows: &mut Vec<Value>, label: &str, items: &Value, field: &str) {
    let items = array(items);
    if items.is_empty() {
        return;
    }
    let name = |v: &Value| {
        if field == "song" {
            line!(v["title"], v["artist"])
        } else {
            display(&v[field])
        }
    };
    let lines = items
        .iter()
        .enumerate()
        .map(|(n, v)| line!(format!("{}. {}", n + 1, name(v)), time(&v["seconds"])))
        .collect::<Vec<_>>();
    rows.push(detail(line!(label, name(&items[0])), lines.join("\n")));
}

fn history(api: &dyn TvApi, input: &Value) -> Result {
    let q = trim(&input["text"], 200);
    let start = offset(input);
    let result = api.get("/activity", json!({"q":q,"offset":start}))?;
    let mut rows = vec![prompt("Search history", "activity.history", json!({}))];
    if !q.is_empty() {
        rows.push(link("Show all", "activity.history", json!({})))
    }
    if start > 0 {
        rows.push(link(
            "Previous page",
            "activity.history",
            json!({"text":q,"offset":start.saturating_sub(100)}),
        ))
    }
    for r in array(&result["rows"]) {
        let ep = if !r["season_number"].is_null() {
            format!("S{} E{}", r["season_number"], r["episode_number"])
        } else {
            String::new()
        };
        let mut label = line!(r["series_title"], ep, r["title"]);
        if label.is_empty() {
            label = "Removed title".into()
        }
        let mut choices = vec![];
        if r["available"] == true && present(&r["key"]) {
            choices.push(json!({"label":"Play from beginning","play":{"label":label,"type":r["media_type"],"id":r["media_id"],"resume":0}}));
            choices.push(json!({"label":"More info","local":r["key"]}));
        }
        choices.push(add(action("Hide from history","activity.hide",json!({"id":r["media_id"],"type":r["media_type"],"day":r["day"]})),
            json!({"confirm":format!("Remove this day’s viewing of {label} from History and Wrapped? Your progress will stay the same.")})));
        rows.push(add(
            folder(&label, choices),
            json!({"note":line!(r["day"],time(&r["seconds"]))}),
        ));
    }
    if start as i64 + 100 < id(&result["count"]) {
        rows.push(link(
            "Next page",
            "activity.history",
            json!({"text":q,"offset":start+100}),
        ))
    }
    Ok(
        json!({"title":line!("History",format!("{} entries",result["count"]),time(&result["total"])),"rows":rows,
        "hint":if q.is_empty(){"Select a title to play it or hide it from history."}else{&q}}),
    )
}
pub(super) fn menu(api: &dyn TvApi, input: &Value) -> Result {
    match text(&input["view"]) {
        "activity.hide" => {
            api.post(
                "/activity/hide",
                json!({"id":valid_id(&input["id"])?,"type":input["type"],"day":input["day"]}),
            )?;
            return Ok(refresh("Hidden from history", true));
        }
        "activity.history" => return history(api, input),
        "activity.wrapped" => {}
        _ => return Err(Error::bad("Unknown activity view")),
    }
    let report = api.get("/wrapped", json!({"year":input["year"]}))?;
    let (s, m, g) = (
        &report["stats"],
        &report["musicStats"],
        &report["gameStats"],
    );
    let mut rows = vec![];
    if array(&report["years"]).len() > 1 {
        rows.push(folder(
            "Choose a year",
            array(&report["years"])
                .iter()
                .map(|year| link(display(year), "activity.wrapped", json!({"year":year})))
                .collect(),
        ));
    }
    let mut summary = vec![
        format!("{} movies", s["movies"]),
        format!("{} shows", s["shows"]),
        format!("{} episodes", s["episodes"]),
    ];
    let (day, streak, binge) = (&s["busiestDay"], &s["longestStreak"], &s["binge"]);
    if present(day) {
        summary.push(line!("Busiest day", day["day"], time(&day["seconds"])))
    }
    if present(streak) {
        summary.push(line!(
            "Longest streak",
            format!("{} days", streak["days"]),
            streak["from"],
            format!("to {}", text(&streak["to"]))
        ))
    }
    if present(binge) {
        summary.push(line!(
            "Biggest marathon",
            binge["title"],
            format!("{} episodes", binge["episodes"]),
            binge["day"]
        ))
    }
    rows.push(detail(
        line!(
            "Viewing time",
            time(&s["seconds"]),
            format!("{} days", s["days"])
        ),
        summary.join("\n"),
    ));
    ranked(&mut rows, "Top movies", &s["topMovies"], "title");
    ranked(&mut rows, "Top shows", &s["topShows"], "title");
    ranked(&mut rows, "Top genres", &s["topGenres"], "name");
    if present(&s["seconds"]) {
        let months = [
            "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
        ];
        let lines = months
            .iter()
            .zip(array(&s["months"]))
            .map(|(name, v)| line!(name, time(v)))
            .collect::<Vec<_>>();
        rows.push(detail("Viewing by month", lines.join("\n")));
    }
    if m.is_object() {
        let mut songs = vec![detail(
            line!(format!("{} plays", m["plays"]), time(&m["seconds"])),
            format!(
                "{} songs\n{} artists\n{} albums\n{} days",
                m["songs"], m["artists"], m["albums"], m["days"]
            ),
        )];
        for (label, key, field) in [
            ("Top songs", "topSongs", "song"),
            ("Top artists", "topArtists", "name"),
            ("Top albums", "topAlbums", "title"),
            ("Top genres", "topGenres", "name"),
        ] {
            ranked(&mut songs, label, &m[key], field);
        }
        let repeat = &m["onRepeat"];
        if repeat.is_object() {
            songs.push(detail(
                "On repeat",
                line!(
                    repeat["title"],
                    repeat["artist"],
                    format!("{} plays", repeat["plays"]),
                    repeat["day"]
                ),
            ))
        }
        rows.push(folder(line!("Music", time(&m["seconds"])), songs));
    }
    if !array(&g["topGames"]).is_empty() {
        let mut games = vec![];
        ranked(&mut games, "Top games", &g["topGames"], "title");
        let longest = &g["longestSession"];
        games.push(detail(
            line!(
                format!("{} sessions", g["sessions"]),
                format!("{} days", g["days"])
            ),
            line!(
                format!("{} games", g["games"]),
                longest["title"],
                longest.is_object().then(|| time(&longest["seconds"]))
            ),
        ));
        rows.push(folder(line!("Games", time(&g["seconds"])), games));
    }
    Ok(json!({"title":format!("Wrapped    ·    {}",display(&report["year"])),"rows":rows}))
}
