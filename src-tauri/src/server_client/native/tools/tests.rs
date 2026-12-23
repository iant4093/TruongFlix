use super::*;
use crate::server_client::native::tests::{grant, listen};
use serde_json::json;

fn request(g: &mut Grant, id: &str, operation: &str, target: &str) {
    assert!(g
        .tools
        .as_mut()
        .unwrap()
        .register(&json!({"id":id,"operation":operation,"input":{"id":target}})));
}

fn reply(id: &str) -> Reply {
    serde_json::from_value(json!({"request":"1".repeat(32),"id":id,"result":{"ok":true}})).unwrap()
}

fn stream(id: &str) -> Reply {
    Reply {
        source: Some(json!({"token":"d".repeat(40),"hls":false,"sidecars":["sub-6.ass"]})),
        ..reply(id)
    }
}

async fn run(g: &mut Grant, reply: Reply) -> Output {
    let mut job = Job::claim(g, &reply).unwrap();
    assert!(Job::claim(g, &reply).is_none());
    let (result, update) = job.validate(reply).await.unwrap();
    job.complete(g, result, update).unwrap()
}

#[tokio::test]
async fn only_the_requesting_movie_can_receive_one_reply_without_credentials() {
    let mut g = grant();
    let before = g.active.path();
    assert!(g.owns(&g.viewer, &g.request));
    assert!(!g.owns(&Viewer::default(), &g.request));
    assert!(Job::claim(&mut g, &reply("unknown")).is_none());
    request(&mut g, "tool-one", "party", "");
    let mut r = reply("tool-one");
    r.request = "e".repeat(32);
    assert!(Job::claim(&mut g, &r).is_none());
    r.request = g.request.clone();
    r.result = json!({"membership":5,"events":[{"text":"hello","key":"private","source":{"data":"private"}}],
        "token":"private","SessionId":"private","headers":{"x":"private"},"track":{"id":42,"ref":"opaque",
        "sidecars":["private"],"access_token":"private","url":"private","filePath":"private"}});
    let output = run(&mut g, r).await;
    assert_eq!(
        output.result,
        json!({"membership":5,"events":[{"text":"hello"}],"track":{"id":42,"ref":"opaque"}})
    );
    assert!(!serde_json::to_string(&output).unwrap().contains("private"));
    assert!(Job::claim(&mut g, &reply("tool-one")).is_none());
    request(&mut g, "tool-two", "subtitleSearch", "");
    let invalid = run(&mut g, stream("tool-two")).await;
    assert!(invalid.error.is_some() && invalid.path.is_none());
    assert_eq!(invalid.id, "tool-two");
    assert_eq!(g.active.path(), before);
    assert!(g.tools.as_ref().unwrap().staged().is_none());
    g.tools = None;
    assert!(Job::claim(&mut g, &stream("tool-two")).is_none());
}

#[tokio::test]
async fn staged_stream_needs_the_matching_frame_and_confirmed_commit_in_either_order() {
    for frame_first in [true, false] {
        let mut g = grant();
        let old = g.active.path();
        let closed = g.active.closed();
        request(&mut g, "change", "stream", "");
        let mut r = stream("change");
        r.result =
            json!({"mode":"direct","token":"private","path":"other","sidecars":["sub-99.srt"]});
        let reply_data = run(&mut g, r).await;
        let new = reply_data.path.unwrap();
        assert_eq!(
            reply_data.result,
            json!({"mode":"direct","sidecars":["sub-6.ass"]})
        );
        assert!(new.starts_with("http://127.0.0.1:9876/_play/") && new.ends_with("/file"));
        assert!(!new.contains(&"d".repeat(40)));
        assert_eq!(g.sources().count(), 2);
        assert!(g.active.matches(&old));
        g.activate(&old);
        if frame_first {
            g.activate(&new);
        }
        assert!(!*closed.borrow());
        request(&mut g, "save", "commit", "change");
        assert!(run(&mut g, reply("save")).await.error.is_none());
        if !frame_first {
            assert!(g.active.matches(&old));
            assert!(!*closed.borrow());
            g.activate(&new);
        }
        assert!(*closed.borrow());
        assert_eq!(g.sources().count(), 1);
        assert!(g.active.matches(&new));
        assert_eq!(g.active.tracks(), [new.replace("/file", "/sub-6.ass")]);
    }
}

#[tokio::test]
async fn failed_commit_and_discard_leave_the_previous_file_playable() {
    let mut g = grant();
    let old = g.active.path();
    request(&mut g, "change", "stream", "");
    let new = run(&mut g, stream("change")).await.path.unwrap();
    let cancelled = g.tools.as_ref().unwrap().staged().unwrap().closed();
    g.activate(&new);
    request(&mut g, "save", "commit", "change");
    let mut failure = reply("save");
    failure.error = Some("Please try again.".into());
    failure.status = Some(409);
    let result = run(&mut g, failure).await;
    assert!(result.error.is_some());
    assert_eq!(result.status, Some(409));
    assert!(g.active.matches(&old));
    request(&mut g, "unrelated", "discard", "other");
    assert!(!*cancelled.borrow());
    request(&mut g, "discard", "discard", "change");
    assert!(*cancelled.borrow());
    g.activate(&new);
    assert!(g.active.matches(&old));
    assert_eq!(g.sources().count(), 1);
}

#[tokio::test]
async fn cancelled_replaced_and_revoked_jobs_cannot_stage_a_late_stream() {
    let mut g = grant();
    let old = g.active.path();
    request(&mut g, "not-sent", "stream", "");
    request(&mut g, "cancel-one", "discard", "not-sent");
    assert!(Job::claim(&mut g, &stream("not-sent")).is_none());
    request(&mut g, "loading", "stream", "");
    let incoming = stream("loading");
    let mut job = Job::claim(&mut g, &incoming).unwrap();
    request(&mut g, "cancel-two", "discard", "loading");
    assert!(job.validate(incoming).await.is_none());
    for reason in ["discard", "stream", "closed"] {
        request(&mut g, "late", "stream", "");
        let incoming = stream("late");
        let mut job = Job::claim(&mut g, &incoming).unwrap();
        let (ready, next) = job.validate(incoming).await.unwrap();
        if reason == "closed" {
            drop(g);
            let mut other = grant();
            request(&mut other, "late", "stream", "");
            assert!(job.complete(&mut other, ready, next).is_none());
            assert!(Job::claim(&mut other, &stream("late")).is_some());
            return;
        }
        request(&mut g, reason, reason, "late");
        assert!(job.complete(&mut g, ready, next).is_none());
        assert!(g.active.matches(&old));
        assert_eq!(g.sources().count(), 1);
    }
}

#[tokio::test]
async fn malformed_or_unavailable_replacements_report_the_id_without_touching_the_grant() {
    let mut g = grant();
    g.home = listen(
        HashMap::from([(
            "index.m3u8".into(),
            b"#EXTM3U\n#EXT-X-PLAYLIST-TYPE:EVENT\n".to_vec(),
        )])
        .into(),
    )
    .await;
    let old = g.active.path();
    for source in [
        json!({"token":"a".repeat(32),"hls":true,"sidecars":[]}),
        json!({"token":"a".repeat(32),"hls":true,"sidecars":["sub-1.srt"]}),
        json!({"token":"other","hls":false,"sidecars":[]}),
        json!({"token":"a".repeat(32),"hls":false,"sidecars":["other"]}),
        json!({"token":"a".repeat(32),"hls":false,"sidecars":[],"path":"other"}),
    ] {
        request(&mut g, "change", "stream", "");
        let mut message = reply("change");
        message.source = Some(source);
        let failure = run(&mut g, message).await;
        assert!(failure.error.is_some() && failure.path.is_none());
        assert_eq!(failure.id, "change");
        assert_eq!(failure.request, g.request);
        assert!(g.active.matches(&old));
        assert_eq!(g.sources().count(), 1);
    }
}

#[tokio::test]
async fn cast_uses_a_separate_revocable_origin_pinned_source() {
    for hls in [true, false] {
        let mut g = grant();
        let before = g.active.path();
        request(&mut g, "render", "cast", "");
        let mut r = reply("render");
        r.result = json!({"mode": if hls { "hls" } else { "direct" }, "duration":100});
        r.source = Some(json!({"token":"b".repeat(32),"hls":hls,"sidecars":[]}));
        let out = run(&mut g, r).await;
        assert!(out.error.is_none() && out.path.is_none());
        assert!(!serde_json::to_string(&out)
            .unwrap()
            .contains(&"b".repeat(32)));
        let (url, closed) = g.tools.as_ref().unwrap().cast().unwrap();
        assert_eq!(url.origin(), g.home.origin());
        assert_eq!(
            url.path(),
            format!(
                "/stream/{}/{}",
                "b".repeat(32),
                if hls { "index.m3u8" } else { "file" }
            )
        );
        assert!(g.active.matches(&before));
        assert_eq!(g.sources().count(), 1);
        assert!(!*closed.borrow());
        if hls {
            request(&mut g, "stop", "castStop", "");
        } else {
            drop(g);
        }
        assert!(*closed.borrow());
    }
}

#[test]
fn tool_tickets_are_bounded_and_long_requests_outlive_ordinary_actions() {
    let mut tools = Tools::default();
    for op in ["episodeNext", "stream", "cast", "party"] {
        assert!(tools.register(&json!({"id":op,"operation":op})));
        tools.pending.get_mut(op).unwrap().started -= Duration::from_secs(171);
        assert_eq!(tools.claim(op).is_some(), op != "party");
    }
    let mut tools = Tools::default();
    for id in 0..MAX_PENDING {
        assert!(tools.register(&json!({"id":id.to_string(),"operation":"party"})));
    }
    assert!(!tools.register(&json!({"id":"extra","operation":"party"})));
    tools.pending.get_mut("0").unwrap().started -= TTL;
    assert!(tools.register(&json!({"id":"extra","operation":"party"})));
    assert!(!tools.register(&json!({"id":"extra","operation":"party"})));
}

#[test]
fn oversized_or_malformed_results_fail_the_same_ticket_without_a_source() {
    for payload in [
        json!({"id":"intent","request":"a".repeat(32),"result":"a".repeat(LIMIT)}),
        json!({"id":"intent","request":"a".repeat(32),"status":"invalid","source":{"token":"private"}}),
    ] {
        let rejected = decode_reply(&payload.to_string()).unwrap();
        assert_eq!(rejected.id, "intent");
        assert_eq!(rejected.request, "a".repeat(32));
        assert!(rejected.error.is_some() && rejected.source.is_none() && rejected.result.is_null());
    }
}
