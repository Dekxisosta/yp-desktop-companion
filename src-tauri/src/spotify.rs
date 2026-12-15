//! Spotify Web API, so "play X" starts X instead of only opening search.
//!
//! Sign-in is Spotify's "authorization code with PKCE" flow for desktop apps: no client secret, no password ever
//! passes through this app. You create a free app at developer.spotify.com, paste its Client ID in Settings and
//! press Connect; Spotify's own page asks you to allow it and sends you back to http://127.0.0.1:<port>/spotify/callback
//! (served by notify.rs). The refresh token is kept in %LOCALAPPDATA%\YuPe Company\spotify.json, readable only by
//! your Windows user. Starting playback needs Spotify Premium (Spotify's rule).

use base64::Engine;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::sync::Mutex;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

#[path = "spotify_control.rs"]
mod control;
pub use control::control;

const SCOPES: &str = "user-read-playback-state user-modify-playback-state user-read-currently-playing user-library-read user-library-modify \
playlist-read-private playlist-read-collaborative playlist-modify-private playlist-modify-public";
const API: &str = "https://api.spotify.com/v1";

/// state, code verifier, client id, redirect uri of a sign-in in progress
static PENDING: Mutex<Option<(String, String, String, String)>> = Mutex::new(None);

fn store_path() -> std::path::PathBuf {
    crate::notify::info_path().with_file_name("spotify.json")
}
fn load() -> Value {
    std::fs::read_to_string(store_path()).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or(json!({}))
}
fn save(v: &Value) {
    let _ = std::fs::create_dir_all(store_path().parent().unwrap());
    let _ = std::fs::write(store_path(), v.to_string());
}
fn now() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

pub fn redirect_uri() -> String {
    format!("http://127.0.0.1:{}/spotify/callback", crate::notify::port())
}

pub fn connected() -> bool {
    load()["refresh_token"].as_str().is_some_and(|t| !t.is_empty())
}

/// Liked Songs needs the library permission; sign-ins from before it was added don't have it.
fn can_read_library() -> bool {
    has_scope("user-library-read")
}
fn has_scope(want: &str) -> bool {
    load()["scope"].as_str().is_some_and(|s| s.split_whitespace().any(|x| x == want))
}

/// "liked songs", "my liked songs", "playlist:Liked Songs"... mean the user's own library, not a search.
fn is_liked(q: &str) -> bool {
    let n = norm(q.trim_start_matches("playlist:"));
    let n = n.strip_prefix("my").unwrap_or(&n);
    matches!(n, "liked" | "likes" | "likedsongs" | "likedsong" | "likedmusic" | "likedplaylist" | "likedsongsplaylist" | "savedsongs")
}

/// Up to 200 of the user's Liked Songs, shuffled (from random parts of the library when it's bigger).
async fn liked_uris(shuffled: bool) -> Result<Vec<String>, String> {
    if !can_read_library() {
        return Err("Spotify hasn't given permission for Liked Songs yet: open Settings and press Connect Spotify once more".into());
    }
    let rnd = || u64::from_str_radix(&crate::notify::random_hex(7), 16).unwrap_or(0);
    let (mut uris, mut pages, mut first) = (Vec::new(), vec![0u64], true);
    while let Some(page) = pages.pop() {
        let (code, res) = api(reqwest::Method::GET, &format!("/me/tracks?limit=50&offset={}", page * 50), None).await?;
        if code != 200 {
            return Err(api_error(code, &res));
        }
        uris.extend(res["items"].as_array().into_iter().flatten().filter_map(|i| i["track"]["uri"].as_str()).filter(|u| u.starts_with("spotify:track:")).map(String::from));
        if first {
            first = false;
            let mut rest: Vec<u64> = (1..res["total"].as_u64().unwrap_or(0).div_ceil(50)).collect();
            if shuffled {
                rest.sort_by_cached_key(|_| rnd());
            }
            rest.truncate(3);
            rest.reverse(); // popped from the end
            pages = rest;
        }
    }
    if shuffled {
        uris.sort_by_cached_key(|_| rnd());
    }
    Ok(uris)
}

/// Run an async Spotify call to completion from any thread (sync Tauri commands run on the UI thread).
fn run<T: Send + 'static>(f: impl std::future::Future<Output = Result<T, String>> + Send + 'static) -> Result<T, String> {
    std::thread::spawn(move || tauri::async_runtime::block_on(f)).join().map_err(|_| "Spotify thread crashed".to_string())?
}

#[tauri::command]
pub fn spotify_status() -> Value {
    let v = load();
    json!({ "connected": connected(), "all_permissions": SCOPES.split_whitespace().all(has_scope), "client_id": v["client_id"], "redirect_uri": redirect_uri() })
}

/// Start sign-in: opens Spotify's consent page in the browser.
#[tauri::command]
pub fn spotify_login(client_id: String) -> Result<(), String> {
    let client_id = client_id.trim().to_string();
    if client_id.len() != 32 || !client_id.chars().all(|c| c.is_ascii_hexdigit()) {
        return Err("that doesn't look like a Spotify Client ID (32 letters and digits from your app's page)".into());
    }
    let verifier = crate::notify::random_hex(48); // 96 chars, allowed set
    let challenge = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
    let state = crate::notify::random_hex(16);
    let redirect = redirect_uri();
    let url = reqwest::Url::parse_with_params(
        "https://accounts.spotify.com/authorize",
        &[
            ("client_id", client_id.as_str()),
            ("response_type", "code"),
            ("redirect_uri", redirect.as_str()),
            ("code_challenge_method", "S256"),
            ("code_challenge", challenge.as_str()),
            ("state", state.as_str()),
            ("scope", SCOPES),
        ],
    )
    .map_err(|e| e.to_string())?;
    *PENDING.lock().unwrap() = Some((state, verifier, client_id, redirect));
    crate::open_url(url.to_string())
}

/// The browser comes back here (via notify.rs) with ?code=..&state=.. Returns a line to show on the page.
pub fn finish_login(query: &str) -> Result<String, String> {
    let params: Vec<(String, String)> = reqwest::Url::parse(&format!("http://x/?{query}")).map_err(|e| e.to_string())?.query_pairs().into_owned().collect();
    let get = |k: &str| params.iter().find(|(a, _)| a == k).map(|(_, b)| b.clone());
    if let Some(err) = get("error") {
        return Err(if err == "access_denied" { "you pressed Cancel on Spotify's page".into() } else { err });
    }
    let (state, verifier, client_id, redirect) = PENDING.lock().unwrap().take().ok_or("no sign-in in progress; press Connect in YuPe Company's Settings again")?;
    if get("state").as_deref() != Some(state.as_str()) {
        return Err("this sign-in link doesn't match the one the app started; press Connect again".into());
    }
    let code = get("code").ok_or("Spotify sent no code")?;
    let tok = run(async move {
        let r = crate::deepl_client()
            .post("https://accounts.spotify.com/api/token")
            .form(&[("grant_type", "authorization_code"), ("code", &code), ("redirect_uri", &redirect), ("client_id", &client_id), ("code_verifier", &verifier)])
            .send()
            .await
            .map_err(|e| e.to_string())?;
        let ok = r.status().is_success();
        let v: Value = r.json().await.map_err(|e| e.to_string())?;
        if !ok {
            return Err(v["error_description"].as_str().or(v["error"].as_str()).unwrap_or("token request refused").to_string());
        }
        Ok((client_id, v))
    })?;
    let (client_id, v) = tok;
    save(&json!({
        "client_id": client_id,
        "refresh_token": v["refresh_token"],
        "scope": v["scope"],
        "access_token": v["access_token"],
        "expires_at": now() + v["expires_in"].as_u64().unwrap_or(3600).saturating_sub(60),
    }));
    crate::actions::log("spotify connected");
    Ok("Spotify is connected to YuPe Company. You can close this tab.".into())
}

#[tauri::command]
pub fn spotify_logout() {
    let _ = std::fs::remove_file(store_path());
}

async fn access_token() -> Result<String, String> {
    let mut v = load();
    if let (Some(t), Some(exp)) = (v["access_token"].as_str(), v["expires_at"].as_u64()) {
        if exp > now() {
            return Ok(t.to_string());
        }
    }
    let (Some(rt), Some(cid)) = (v["refresh_token"].as_str().map(String::from), v["client_id"].as_str().map(String::from)) else {
        return Err("Spotify isn't connected (Settings → Spotify)".into());
    };
    let r = crate::deepl_client()
        .post("https://accounts.spotify.com/api/token")
        .form(&[("grant_type", "refresh_token"), ("refresh_token", rt.as_str()), ("client_id", cid.as_str())])
        .send()
        .await
        .map_err(|e| e.to_string())?;
    let ok = r.status().is_success();
    let t: Value = r.json().await.map_err(|e| e.to_string())?;
    if !ok {
        return Err(format!("Spotify sign-in expired, press Connect again ({})", t["error"].as_str().unwrap_or("refused")));
    }
    v["access_token"] = t["access_token"].clone();
    v["expires_at"] = json!(now() + t["expires_in"].as_u64().unwrap_or(3600).saturating_sub(60));
    if t["refresh_token"].is_string() {
        v["refresh_token"] = t["refresh_token"].clone(); // Spotify may rotate it
    }
    save(&v);
    Ok(v["access_token"].as_str().unwrap_or_default().to_string())
}

async fn api(method: reqwest::Method, path: &str, body: Option<Value>) -> Result<(u16, Value), String> {
    let tok = access_token().await?;
    let mut rq = crate::deepl_client().request(method, format!("{API}{path}")).bearer_auth(tok).timeout(Duration::from_secs(10));
    rq = match body {
        Some(b) => rq.json(&b),
        None => rq.header("Content-Length", "0"),
    };
    let r = rq.send().await.map_err(|e| e.to_string())?;
    let code = r.status().as_u16();
    let text = r.text().await.unwrap_or_default();
    Ok((code, serde_json::from_str(&text).unwrap_or(json!({ "raw": text }))))
}

fn norm(s: &str) -> String {
    s.to_lowercase().chars().filter(|c| c.is_alphanumeric()).collect()
}

/// Search, then start the best match on the Spotify app on this PC (opening Spotify first if needed).
pub fn play(query: &str) -> Result<String, String> {
    // "{play:playlist:gym|shuffle}" / "{play:liked|in order}"; without either, Spotify's shuffle stays as it is
    let (query, shuffle) = match query.rsplit_once('|') {
        Some((q, m)) => (q, match norm(m).as_str() { "shuffle" | "shuffled" => Some(true), "inorder" | "noshuffle" => Some(false), _ => None }),
        None => (query, None),
    };
    let query = query.trim().to_string();
    run(async move {
        if is_liked(&query) {
            let mixed = shuffle != Some(false);
            let uris = liked_uris(mixed).await?;
            if uris.is_empty() {
                return Err("there's nothing in your Liked Songs".into());
            }
            let device = pick_device().await?;
            if !mixed {
                let _ = control::set_shuffle(false, &device).await;
            }
            let (code, res) = api(reqwest::Method::PUT, &format!("/me/player/play?device_id={device}"), Some(json!({ "uris": uris }))).await?;
            if code >= 300 {
                return Err(api_error(code, &res));
            }
            return Ok(format!("playing your Liked Songs, {} ({} queued)", if mixed { "shuffled" } else { "newest first" }, uris.len()));
        }
        let q = query.trim_start_matches("artist:").trim_start_matches("playlist:").trim().to_string();
        let want_artist = query.starts_with("artist:");
        let want_playlist = query.starts_with("playlist:");
        // their own playlists come before strangers' public ones with the same name
        if want_playlist {
            if let Some(p) = control::own_playlist(&q).await? {
                return start(json!({ "context_uri": p["uri"] }), &format!("your playlist {}", p["name"].as_str().unwrap_or("")), shuffle).await;
            }
        }
        let (code, res) = api(reqwest::Method::GET, &format!("/search?type=track,artist,playlist&limit=5&q={}", urlencode(&q)), None).await?;
        if code != 200 {
            return Err(api_error(code, &res));
        }
        let artist = res["artists"]["items"].as_array().and_then(|a| a.iter().find(|x| x.is_object()).cloned());
        let track = res["tracks"]["items"].as_array().and_then(|a| a.iter().find(|x| x.is_object()).cloned());
        let playlist = res["playlists"]["items"].as_array().and_then(|a| a.iter().find(|x| x.is_object()).cloned());
        // "daft punk" -> the artist; "around the world daft punk" -> the track
        let artist_hit = artist.as_ref().filter(|a| want_artist || norm(a["name"].as_str().unwrap_or("")) == norm(&q));
        let (body, what) = if let Some(a) = artist_hit {
            (json!({ "context_uri": a["uri"] }), format!("{} (artist)", a["name"].as_str().unwrap_or("")))
        } else if let (true, Some(p)) = (want_playlist, playlist.as_ref()) {
            (json!({ "context_uri": p["uri"] }), format!("the playlist {}", p["name"].as_str().unwrap_or("")))
        } else if let Some(t) = track {
            let by = t["artists"].as_array().and_then(|a| a.first()).and_then(|a| a["name"].as_str()).unwrap_or("");
            (json!({ "uris": [t["uri"]] }), format!("{} by {by}", t["name"].as_str().unwrap_or("")))
        } else {
            return Err(format!("Spotify found nothing for \"{q}\""));
        };
        start(body, &what, shuffle).await
    })
}

async fn start(body: Value, what: &str, shuffle: Option<bool>) -> Result<String, String> {
    let device = pick_device().await?;
    // before starting, so a shuffled playlist opens on a random song; an idle player refuses, so then again after
    let mut pending = shuffle;
    if let Some(on) = shuffle {
        if control::set_shuffle(on, &device).await.is_ok() {
            pending = None;
        }
    }
    let (code, res) = api(reqwest::Method::PUT, &format!("/me/player/play?device_id={device}"), Some(body)).await?;
    if code >= 300 {
        return Err(api_error(code, &res));
    }
    if let Some(on) = pending {
        std::thread::sleep(Duration::from_millis(700));
        control::set_shuffle(on, &device).await.map_err(|e| format!("started {what}, but couldn't change shuffle: {e}"))?;
    }
    Ok(format!("playing {what}{}", match shuffle { Some(true) => ", shuffled", Some(false) => ", in order", None => "" }))
}

/// A device to play on: the active one, else this PC's Spotify app (started if it isn't running).
async fn pick_device() -> Result<String, String> {
    for attempt in 0..8 {
        let (code, res) = api(reqwest::Method::GET, "/me/player/devices", None).await?;
        if code != 200 {
            return Err(api_error(code, &res));
        }
        let devs = res["devices"].as_array().cloned().unwrap_or_default();
        let pick = devs.iter().find(|d| d["is_active"] == true)
            .or_else(|| devs.iter().find(|d| d["type"] == "Computer"))
            .or_else(|| devs.first());
        if let Some(d) = pick {
            return Ok(d["id"].as_str().unwrap_or_default().to_string());
        }
        if attempt == 0 {
            let _ = crate::actions::run_action("open".into(), Some("Spotify".into()), None);
        }
        std::thread::sleep(Duration::from_millis(1500)); // own thread (see run), so blocking is fine
    }
    Err("Spotify didn't show up as a player; open it, then ask again".into())
}

fn api_error(code: u16, v: &Value) -> String {
    let reason = v["error"]["reason"].as_str().unwrap_or("");
    let msg = v["error"]["message"].as_str().unwrap_or("");
    match (code, reason) {
        (403, "PREMIUM_REQUIRED") => "Spotify only lets apps start songs on Premium accounts".into(),
        (403, _) if msg.to_lowercase().contains("scope") => "Spotify needs one more permission: open Settings and press Connect Spotify again".into(),
        (403, _) if msg.to_lowercase().contains("user") => "this Spotify account isn't on the app's user list (Dashboard → your app → User Management)".into(),
        (401, _) => "Spotify sign-in expired, press Connect again".into(),
        (404, _) => "no active Spotify player; open Spotify and try again".into(),
        (429, _) => "Spotify says too many requests; try again in a minute".into(),
        _ => format!("Spotify error {code}: {}", if msg.is_empty() { reason } else { msg }),
    }
}

fn urlencode(s: &str) -> String {
    s.bytes().map(|b| match b {
        b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => (b as char).to_string(),
        _ => format!("%{b:02X}"),
    }).collect()
}

#[cfg(test)]
mod tests {
    #[test]
    fn liked_songs_phrases() {
        for q in ["liked", "Liked Songs", "my liked songs", "playlist:Liked Songs", "playlist:My Liked Songs"] { assert!(super::is_liked(q), "{q}"); }
        for q in ["Elekt", "playlist:Chill", "artist:Liked", "songs I liked by Mili", "I Like It"] { assert!(!super::is_liked(q), "{q}"); }
    }

    #[test]
    fn pkce_challenge_matches_rfc_example() {
        // RFC 7636 appendix B
        use base64::Engine;
        use sha2::{Digest, Sha256};
        let c = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(Sha256::digest(b"dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"));
        assert_eq!(c, "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
    }
}
