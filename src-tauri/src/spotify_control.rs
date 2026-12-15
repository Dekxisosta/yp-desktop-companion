//! The rest of Yu's Spotify control, as `{spotify:COMMAND|ARGUMENT}` (see `control`): likes, queue, shuffle, repeat,
//! seeking and the user's own playlists. Uses the endpoints from Spotify's February 2026 API change
//! (/me/library for likes, /playlists/{id}/items for playlist edits).

use super::*;
use reqwest::Method;

struct Track {
    uri: String,
    name: String, // "Song by Artist"
    progress: u64,
    duration: u64,
}

/// A playlist removal waiting for the user's click: exactly this song from exactly this playlist.
static STAGED: Mutex<Option<(String, String, String)>> = Mutex::new(None); // playlist id, track uri, description

fn need(scopes: &[&str]) -> Result<(), String> {
    if scopes.iter().all(|s| has_scope(s)) {
        return Ok(());
    }
    Err("Spotify hasn't given permission for that yet: open Settings and press Connect Spotify once more".into())
}

async fn call(method: Method, path: &str, body: Option<Value>) -> Result<Value, String> {
    let (code, v) = api(method, path, body).await?;
    if code >= 300 { Err(api_error(code, &v)) } else { Ok(v) }
}

fn title(t: &Value) -> String {
    let by = t["artists"][0]["name"].as_str().unwrap_or("");
    let name = t["name"].as_str().unwrap_or("");
    if by.is_empty() { name.to_string() } else { format!("{name} by {by}") }
}

async fn current() -> Result<Track, String> {
    let v = call(Method::GET, "/me/player/currently-playing", None).await?;
    let t = &v["item"];
    match t["uri"].as_str() {
        Some(u) if u.starts_with("spotify:track:") => Ok(Track {
            uri: u.into(),
            name: title(t),
            progress: v["progress_ms"].as_u64().unwrap_or(0),
            duration: t["duration_ms"].as_u64().unwrap_or(0),
        }),
        Some(_) => Err("what's playing isn't a regular Spotify song".into()),
        None => Err("no song is playing on Spotify".into()),
    }
}

async fn is_saved(uri: &str) -> Result<bool, String> {
    Ok(call(Method::GET, &format!("/me/library/contains?uris={}", urlencode(uri)), None).await?[0] == true)
}

/// "my gym playlist" -> "gym"
fn playlist_key(s: &str) -> String {
    let n = norm(s);
    let n = n.strip_suffix("playlist").filter(|x| !x.is_empty()).unwrap_or(&n);
    n.strip_prefix("my").filter(|x| x.len() > 2).unwrap_or(n).to_string()
}

/// Index of the playlist called `want`: the exact name, else the only one whose name contains it.
fn pick_playlist(names: &[String], want: &str) -> Result<Option<usize>, String> {
    let k = playlist_key(want);
    if k.is_empty() {
        return Ok(None);
    }
    if let Some(i) = names.iter().position(|n| norm(n) == norm(want)).or_else(|| names.iter().position(|n| playlist_key(n) == k)) {
        return Ok(Some(i));
    }
    let hits: Vec<usize> = (0..names.len()).filter(|&i| norm(&names[i]).contains(&k)).collect();
    match hits.len() {
        0 => Ok(None),
        1 => Ok(Some(hits[0])),
        _ => Err(format!("several playlists match \"{want}\": {}", hits.iter().take(5).map(|&i| names[i].as_str()).collect::<Vec<_>>().join(", "))),
    }
}

async fn my_playlists() -> Result<Vec<Value>, String> {
    let mut all = Vec::new();
    for page in 0..6 {
        let v = call(Method::GET, &format!("/me/playlists?limit=50&offset={}", page * 50), None).await?;
        all.extend(v["items"].as_array().into_iter().flatten().filter(|p| p.is_object()).cloned());
        if v["next"].is_null() {
            break;
        }
    }
    Ok(all)
}

fn names(list: &[Value]) -> Vec<String> {
    list.iter().map(|p| p["name"].as_str().unwrap_or("").to_string()).collect()
}

/// One of the user's own or followed playlists, for playing. None = not in their library (then search Spotify).
pub(super) async fn own_playlist(want: &str) -> Result<Option<Value>, String> {
    if !has_scope("playlist-read-private") {
        return Ok(None);
    }
    let list = my_playlists().await?;
    Ok(pick_playlist(&names(&list), want)?.map(|i| list[i].clone()))
}

/// A playlist the user may edit: (id, name).
async fn editable(want: &str) -> Result<(String, String), String> {
    if want.is_empty() {
        return Err("which playlist?".into());
    }
    need(&["playlist-read-private", "playlist-modify-private", "playlist-modify-public"])?;
    let me = call(Method::GET, "/me", None).await?;
    let list: Vec<Value> = my_playlists().await?.into_iter().filter(|p| p["collaborative"] == true || (p["owner"]["id"].is_string() && p["owner"]["id"] == me["id"])).collect();
    let i = pick_playlist(&names(&list), want)?.ok_or_else(|| format!("you don't have a playlist of your own called \"{want}\""))?;
    Ok((list[i]["id"].as_str().unwrap_or("").into(), list[i]["name"].as_str().unwrap_or("").into()))
}

pub(super) async fn set_shuffle(on: bool, device: &str) -> Result<(), String> {
    call(Method::PUT, &format!("/me/player/shuffle?state={on}&device_id={device}"), None).await.map(|_| ())
}

fn on_off(s: &str) -> Option<bool> {
    match norm(s).as_str() {
        "on" | "true" | "yes" => Some(true),
        "off" | "false" | "no" => Some(false),
        _ => None,
    }
}

fn repeat_state(s: &str) -> Option<&'static str> {
    match norm(s).as_str() {
        "song" | "track" | "one" | "this" | "thissong" => Some("track"),
        "all" | "context" | "playlist" | "album" | "on" => Some("context"),
        "off" | "none" | "no" | "stop" => Some("off"),
        _ => None,
    }
}

/// "1:30", "90", "+15", "-15", "start" -> a position in ms, kept inside the song.
fn seek_to(s: &str, now: u64, len: u64) -> Option<u64> {
    let s = s.trim().trim_end_matches(|c: char| c.is_ascii_alphabetic()).trim();
    let secs = |t: &str| -> Option<u64> {
        let mut total = 0u64;
        for p in t.split(':') {
            total = total.checked_mul(60)?.checked_add(p.trim().parse().ok()?)?;
        }
        total.checked_mul(1000)
    };
    let pos = if s.is_empty() {
        0
    } else if let Some(r) = s.strip_prefix('+') {
        now.saturating_add(secs(r)?)
    } else if let Some(r) = s.strip_prefix('-') {
        now.saturating_sub(secs(r)?)
    } else {
        secs(s)?
    };
    Some(pos.min(len.saturating_sub(1000)))
}

/// `arg` is "command" or "command|argument". An answer starting with '?' asks the user to confirm first;
/// one starting with '=' is information she should tell them.
pub fn control(arg: &str, confirmed: bool) -> Result<String, String> {
    let (cmd, rest) = arg.split_once(['|', ':']).unwrap_or((arg, ""));
    let (cmd, rest) = (norm(cmd), rest.trim().to_string());
    run(async move {
        match cmd.as_str() {
            "like" | "unlike" => {
                need(&["user-library-modify"])?;
                let t = current().await?;
                let like = cmd == "like";
                call(if like { Method::PUT } else { Method::DELETE }, &format!("/me/library?uris={}", urlencode(&t.uri)), None).await?;
                Ok(if like { format!("added {} to your Liked Songs", t.name) } else { format!("took {} out of your Liked Songs", t.name) })
            }
            "status" => {
                let t = current().await?;
                let p = call(Method::GET, "/me/player", None).await?;
                let liked = if has_scope("user-library-read") {
                    if is_saved(&t.uri).await? { " It's in their Liked Songs." } else { " It's not in their Liked Songs." }
                } else { "" };
                let repeat = match p["repeat_state"].as_str() { Some("track") => "this song", Some("context") => "all", _ => "off" };
                Ok(format!("=On Spotify: {}.{liked} Shuffle is {}, repeat is {repeat}.", t.name, if p["shuffle_state"] == true { "on" } else { "off" }))
            }
            "upnext" => {
                let v = call(Method::GET, "/me/player/queue", None).await?;
                let next: Vec<String> = v["queue"].as_array().into_iter().flatten().take(5).map(title).filter(|t| !t.is_empty()).collect();
                Ok(if next.is_empty() { "=Nothing is queued on Spotify.".into() } else { format!("=Next up on Spotify: {}.", next.join("; ")) })
            }
            "queue" => {
                if rest.is_empty() {
                    return Err("queue which song?".into());
                }
                let v = call(Method::GET, &format!("/search?type=track&limit=5&q={}", urlencode(&rest)), None).await?;
                let t = v["tracks"]["items"].as_array().and_then(|a| a.iter().find(|x| x.is_object())).cloned().ok_or_else(|| format!("Spotify found nothing for \"{rest}\""))?;
                let device = pick_device().await?;
                call(Method::POST, &format!("/me/player/queue?uri={}&device_id={device}", urlencode(t["uri"].as_str().unwrap_or(""))), None).await?;
                Ok(format!("queued {}", title(&t)))
            }
            "shuffle" => {
                let on = on_off(&rest).ok_or("shuffle on or off?")?;
                set_shuffle(on, &pick_device().await?).await?;
                Ok(format!("turned shuffle {}", if on { "on" } else { "off" }))
            }
            "repeat" => {
                let state = repeat_state(&rest).ok_or("repeat song, all or off?")?;
                call(Method::PUT, &format!("/me/player/repeat?state={state}&device_id={}", pick_device().await?), None).await?;
                Ok(match state { "track" => "repeating this song", "context" => "repeating all of it", _ => "turned repeat off" }.into())
            }
            "seek" | "restart" => {
                let t = current().await?;
                let to = if cmd == "restart" { "start" } else { rest.as_str() };
                let pos = seek_to(to, t.progress, t.duration).ok_or_else(|| format!("couldn't read the time \"{rest}\""))?;
                call(Method::PUT, &format!("/me/player/seek?position_ms={pos}"), None).await?;
                Ok(format!("jumped to {}:{:02} in {}", pos / 60_000, pos / 1000 % 60, t.name))
            }
            "playlists" => {
                need(&["playlist-read-private"])?;
                let n = names(&my_playlists().await?);
                Ok(if n.is_empty() { "=They have no playlists on Spotify.".into() } else { format!("=Their {} Spotify playlists include: {}.", n.len(), n.iter().take(12).cloned().collect::<Vec<_>>().join("; ")) })
            }
            "add" => {
                let t = current().await?; // the song first: it may change while we look up the playlist
                let (id, name) = editable(&rest).await?;
                call(Method::POST, &format!("/playlists/{id}/items"), Some(json!({ "uris": [t.uri] }))).await?;
                Ok(format!("added {} to {name}", t.name))
            }
            "create" => {
                if rest.is_empty() {
                    return Err("what should the playlist be called?".into());
                }
                need(&["playlist-modify-private"])?;
                let name: String = rest.chars().take(100).collect();
                call(Method::POST, "/me/playlists", Some(json!({ "name": name, "public": false }))).await?;
                Ok(format!("made a private playlist called {name}"))
            }
            "remove" if confirmed => {
                let (id, uri, what) = STAGED.lock().unwrap().take().ok_or("nothing is waiting to be removed")?;
                call(Method::DELETE, &format!("/playlists/{id}/items"), Some(json!({ "items": [{ "uri": uri }] }))).await?;
                Ok(format!("removed {what}"))
            }
            "remove" => {
                let t = current().await?;
                let (id, name) = editable(&rest).await?;
                let what = format!("{} from {name}", t.name);
                *STAGED.lock().unwrap() = Some((id, t.uri, what.clone()));
                Ok(format!("?Remove {what}?"))
            }
            other => Err(format!("unknown Spotify command \"{other}\"")),
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn seeking() {
        for (s, want) in [("1:30", 90_000), ("90", 90_000), ("+15", 75_000), ("-15", 45_000), ("-15s", 45_000), ("-90", 0), ("start", 0), ("0", 0), ("9:00", 199_000)] {
            assert_eq!(seek_to(s, 60_000, 200_000), Some(want), "{s}");
        }
        assert_eq!(seek_to("1:xx:3", 0, 1000), None);
    }

    #[test]
    fn playlist_matching() {
        let n: Vec<String> = ["Gym", "Gym Hardcore", "Late Night Drive", "Study A", "Study B"].map(String::from).to_vec();
        assert_eq!(pick_playlist(&n, "my gym playlist"), Ok(Some(0)));
        assert_eq!(pick_playlist(&n, "late night"), Ok(Some(2)));
        assert_eq!(pick_playlist(&n, "jazz"), Ok(None));
        assert!(pick_playlist(&n, "study").is_err());
    }

    #[test]
    fn modes() {
        assert_eq!(repeat_state("this song"), Some("track"));
        assert_eq!(repeat_state("all"), Some("context"));
        assert_eq!(repeat_state("off"), Some("off"));
        assert_eq!(on_off("On"), Some(true));
        assert_eq!(on_off(""), None);
    }
}
