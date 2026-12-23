use super::*;
const FIELDS: &[(&str, &str)] = &[
    ("title", "Title"),
    ("sortTitle", "Sort title"),
    ("overview", "Overview"),
    ("genres", "Genres"),
    ("year", "Release year"),
    ("tags", "Tags"),
    ("edition", "Edition"),
];
pub(super) fn menu(api: &dyn TvApi, input: &Value, prefs: &Value) -> Result {
    require(api.admin(), 403, "Admin profile required")?;
    let item = short(&input["item"]);
    let view = text(&input["view"]);
    let mut art = or(&prefs["art"][&item], &json!({}));
    let field = short(&input["field"]);
    let mut rows = vec![];
    let change = match view {
        "library.meta" => {
            for &(field, label) in FIELDS {
                let stored = &prefs["edits"][&item][field];
                let name = if stored.is_array() {
                    array(stored)
                        .iter()
                        .map(display)
                        .collect::<Vec<_>>()
                        .join(", ")
                } else {
                    display(stored)
                };
                let question = if matches!(field, "genres" | "tags") {
                    format!("{label} (comma separated)")
                } else {
                    label.to_owned()
                };
                let edit = add(
                    action(
                        format!("Edit {}", label.to_lowercase()),
                        "library.meta.edit",
                        json!({"item":item,"field":field}),
                    ),
                    json!({"ask":question}),
                );
                rows.push(if present(stored) {
                    folder(
                        line!(label, name.chars().take(64).collect::<String>()),
                        vec![
                            edit,
                            action(
                                "Clear override",
                                "library.meta.edit",
                                json!({"item":item,"field":field,"clear":true}),
                            ),
                        ],
                    )
                } else {
                    edit
                })
            }
            if input["matched"] == true {
                rows.push(link(
                    "Change artwork",
                    "library.meta.art",
                    json!({"item":item}),
                ));
                rows.push(add(
                    action(
                        "Refresh metadata",
                        "library.meta.refresh",
                        json!({"item":item}),
                    ),
                    json!({"confirm":"Refresh this title’s metadata for all profiles?"}),
                ));
            }
            rows.push(action(
                "Import local metadata",
                "library.meta.local",
                json!({"item":item}),
            ));
            return Ok(
                json!({"title":"Edit metadata","rows":rows,"hint":"Library edits affect all profiles."}),
            );
        }
        "library.meta.art" => {
            let options = api.get("/shelves/artwork", json!({"item":item}))?;
            for (field, name) in [
                ("poster", "Poster"),
                ("backdrop", "Backdrop"),
                ("logo", "Logo"),
            ] {
                let choices = array(&options[field])
                    .iter()
                    .enumerate()
                    .map(|(n, url)| {
                        add(
                            action(
                                format!("{name} {}", n + 1),
                                "library.meta.select",
                                json!({"item":item,"field":field,"url":url}),
                            ),
                            json!({"poster":url,"badge":if url==&art[field]{"Current"}else{""}}),
                        )
                    })
                    .collect::<Vec<_>>();
                if !choices.is_empty() {
                    rows.push(json!({"label":name,"group":grid(name,choices,"")}))
                }
                if present(&art[field]) {
                    rows.push(action(
                        format!("Reset {field}"),
                        "library.meta.select",
                        json!({"item":item,"field":field,"clear":true}),
                    ))
                }
            }
            return Ok(json!({"title":"Artwork","rows":rows}));
        }
        "library.meta.select" => {
            require(
                matches!(field.as_str(), "poster" | "backdrop" | "logo"),
                400,
                "Unknown artwork type",
            )?;
            if input["clear"] == true {
                remove(&mut art, &field)
            } else {
                let options = api.get("/shelves/artwork", json!({"item":item}))?;
                let url = json!(trim(&input["url"], 800));
                require(
                    array(&options[&field]).contains(&url),
                    409,
                    "Artwork changed. Refresh and try again.",
                )?;
                art[&field] = url;
            }
            json!({"action":"art","key":item,"art":art})
        }
        "library.meta.edit" => {
            require(
                FIELDS.iter().any(|(name, _)| name == &field),
                400,
                "Unknown metadata field",
            )?;
            let value = trim(
                &input["text"],
                if field == "overview" { 12000 } else { 300 },
            );
            let next = if input["clear"] == true {
                Value::Null
            } else {
                match field.as_str() {
                    "year" => json!(value
                        .parse::<i64>()
                        .map_err(|_| Error::bad("Enter a release year"))?),
                    "tags" | "genres" => json!(value
                        .split(',')
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .collect::<Vec<_>>()),
                    _ => json!(value),
                }
            };
            json!({"action":"edit","keys":[item],"patch":{(field):next}})
        }
        "library.meta.local" => json!({"action":"local","key":item}),
        "library.meta.refresh" => json!({"action":"refresh","keys":[item]}),
        _ => return Err(Error::bad("Unknown metadata action")),
    };
    api.post("/shelves/change", json!({"change":change}))?;
    Ok(refresh("Metadata updated", true))
}
