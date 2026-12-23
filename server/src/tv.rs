//! Remote-friendly menus shared by desktop and standalone hosts.
//! TV clients select an intent. Only this module chooses API endpoints and
//! the host supplies credentials from the authenticated session.
use crate::library::{array, identity, merge, num, or, text};
use crate::{check, id, json, require, Error, Result, Value};
use std::collections::{HashMap, HashSet};

pub trait TvApi {
    fn profile(&self) -> i64;
    fn adult(&self) -> bool;
    fn admin(&self) -> bool;
    fn standalone(&self) -> bool;
    fn get(&self, path: &str, query: Value) -> Result;
    fn post(&self, path: &str, body: Value) -> Result;
}

pub fn string_params(values: Value) -> Value {
    let mut out = json!({});
    if let Some(m) = values.as_object() {
        for (k, v) in m {
            if !v.is_null() && v != "" {
                out[k] = json!(display(v))
            }
        }
    }
    out
}
fn display(v: &Value) -> String {
    match v {
        Value::Null => String::new(),
        Value::String(s) => s.clone(),
        Value::Number(n) if n.as_f64().is_some_and(|x| x.fract() == 0.) => format!("{:.0}", num(v)),
        _ => v.to_string(),
    }
}
fn present(v: &Value) -> bool {
    !v.is_null() && v != "" && v != false && v.as_f64() != Some(0.)
}
fn join(values: &[Value]) -> String {
    values
        .iter()
        .filter(|v| present(v))
        .map(display)
        .collect::<Vec<_>>()
        .join("   ·   ")
}
macro_rules! line{($($part:expr),*$(,)?)=>{join(&[$(json!($part)),*])}}
fn trim(v: &Value, n: usize) -> String {
    text(v).trim().chars().take(n).collect()
}
fn short(v: &Value) -> String {
    trim(v, 160)
}
fn valid_id(v: &Value) -> Result<i64> {
    v.as_i64()
        .filter(|id| (1..=2_147_483_647).contains(id))
        .ok_or_else(|| Error::bad("Invalid selection"))
}
fn entry(input: &Value) -> Result {
    require(
        matches!(text(&input["kind"]), "movie" | "tv"),
        400,
        "Choose a movie or show",
    )?;
    Ok(json!({"kind":input["kind"],"id":valid_id(&input["id"])?}))
}
fn add(mut v: Value, fields: Value) -> Value {
    merge(&mut v, &fields);
    v
}
fn remove(v: &mut Value, key: &str) {
    if let Some(m) = v.as_object_mut() {
        m.remove(key);
    }
}
fn page(view: &str, mut args: Value) -> Value {
    args["view"] = json!(view);
    args
}
fn link(label: impl Into<String>, view: &str, args: Value) -> Value {
    json!({"label":label.into(),"open":page(view,args)})
}
fn action(label: impl Into<String>, view: &str, args: Value) -> Value {
    json!({"label":label.into(),"run":page(view,args)})
}
fn prompt(label: impl Into<String>, view: &str, args: Value) -> Value {
    let label = label.into();
    add(link(&label, view, args), json!({"ask":label}))
}
fn folder(label: impl Into<String>, rows: Vec<Value>) -> Value {
    let label = label.into();
    json!({"label":label,"group":{"title":label,"rows":rows}})
}
fn current(label: impl Into<String>, selected: bool) -> String {
    let mut label = label.into();
    if selected {
        label.push_str("     ·     Current")
    }
    label
}
fn grid(title: impl Into<String>, rows: Vec<Value>, hint: &str) -> Value {
    let mut result = json!({"title":title.into(),"rows":rows,"grid":true});
    if !hint.is_empty() {
        result["hint"] = json!(hint)
    }
    result
}
fn refresh(message: &str, changed: bool) -> Value {
    json!({"reload":true,"message":message,"changed":changed})
}
fn offset(input: &Value) -> usize {
    id(&input["offset"]).clamp(0, i32::MAX as i64) as usize
}

mod activity;
mod catalog;
mod collections;
mod library;
mod metadata;
mod music;
mod pc;
mod queue;
#[cfg(test)]
mod tests;

pub fn menu(api: &dyn TvApi, input: &Value) -> Result {
    let view = input["view"]
        .as_str()
        .ok_or_else(|| Error::bad("Choose an action"))?;
    match view.split_once('.').map(|(s, _)| s) {
        Some("pc") => pc::menu(api, input),
        Some("library") => library::menu(api, input),
        Some("activity") => activity::menu(api, input),
        Some("queue") => queue::menu(api, input),
        Some("music") => music::menu(api, input),
        Some("catalog") => catalog::menu(api, input),
        _ => Err(Error::new(404, "Unknown TV action")),
    }
}
