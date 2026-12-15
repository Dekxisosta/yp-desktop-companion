//! Lets your scripts and AI agents tell Yu something ("the build finished"), and she tells you.
//!
//! A tiny HTTP endpoint on 127.0.0.1 only (never the network):
//!   POST /notify   Authorization: Bearer <token>   {"message": "...", "from": "Claude Code", "status": "done|failed|info"}
//!   GET  /health
//! The port and token are written to %LOCALAPPDATA%\YuPe Company\notify.json, which only your Windows user can read;
//! the `yu` command reads it from there. Requests from web pages are refused (they carry an Origin header), so a
//! website you visit can't make her talk.

use serde_json::{json, Value};
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::PathBuf;
use std::time::Duration;
use tauri::{AppHandle, Emitter, Runtime};

pub const FIRST_PORT: u16 = 8360;
static PORT: std::sync::atomic::AtomicU16 = std::sync::atomic::AtomicU16::new(FIRST_PORT);
/// The port the server got (8360 unless something else had it).
pub fn port() -> u16 {
    PORT.load(std::sync::atomic::Ordering::Relaxed)
}

pub fn info_path() -> PathBuf {
    PathBuf::from(std::env::var("LOCALAPPDATA").unwrap_or_else(|_| ".".into())).join("YuPe Company").join("notify.json")
}

#[cfg(windows)]
pub fn random_hex(bytes: usize) -> String {
    #[link(name = "bcrypt")]
    extern "system" {
        fn BCryptGenRandom(alg: *mut std::ffi::c_void, buf: *mut u8, len: u32, flags: u32) -> i32;
    }
    let mut b = vec![0u8; bytes];
    let ok = unsafe { BCryptGenRandom(std::ptr::null_mut(), b.as_mut_ptr(), bytes as u32, 2) } == 0; // SYSTEM_PREFERRED_RNG
    assert!(ok, "no system RNG");
    b.iter().map(|x| format!("{x:02x}")).collect()
}
#[cfg(not(windows))]
pub fn random_hex(bytes: usize) -> String {
    use std::hash::{BuildHasher, Hasher};
    (0..bytes.div_ceil(8))
        .map(|i| {
            let mut h = std::collections::hash_map::RandomState::new().build_hasher();
            h.write_usize(i);
            format!("{:016x}", h.finish())
        })
        .collect::<String>()[..bytes * 2]
        .to_string()
}

/// Same token across restarts, so scripts keep working.
fn token() -> String {
    std::fs::read_to_string(info_path())
        .ok()
        .and_then(|t| serde_json::from_str::<Value>(&t).ok())
        .and_then(|v| v["token"].as_str().map(String::from))
        .filter(|t| t.len() >= 32)
        .unwrap_or_else(|| random_hex(24))
}

/// Start listening (background thread). Returns the port.
pub fn start<R: Runtime>(app: AppHandle<R>) -> Result<u16, String> {
    let (listener, port) = (FIRST_PORT..FIRST_PORT + 10)
        .find_map(|p| TcpListener::bind(("127.0.0.1", p)).ok().map(|l| (l, p)))
        .ok_or("no free port for notifications")?;
    PORT.store(port, std::sync::atomic::Ordering::Relaxed);
    let token = token();
    let path = info_path();
    let _ = std::fs::create_dir_all(path.parent().unwrap());
    std::fs::write(&path, json!({ "port": port, "token": token, "url": format!("http://127.0.0.1:{port}/notify") }).to_string())
        .map_err(|e| e.to_string())?;
    std::thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            let (app, token) = (app.clone(), token.clone());
            std::thread::spawn(move || {
                let _ = handle(stream, &app, &token);
            });
        }
    });
    Ok(port)
}

fn reply(s: &mut TcpStream, code: u16, body: Value) -> std::io::Result<()> {
    let text = body.to_string();
    let reason = match code { 200 => "OK", 400 => "Bad Request", 401 => "Unauthorized", 403 => "Forbidden", 413 => "Payload Too Large", _ => "Not Found" };
    write!(s, "HTTP/1.1 {code} {reason}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{text}", text.len())
}

fn reply_page(s: &mut TcpStream, ok: bool, text: &str) -> std::io::Result<()> {
    let esc = text.replace('&', "&amp;").replace('<', "&lt;");
    let body = format!(
        "<!doctype html><meta charset=utf-8><title>YuPe Company</title><body style=\"font:16px monospace;background:#ff9ecb;display:grid;place-items:center;height:100vh;margin:0\"><div style=\"background:#fff;border:3px solid #1b1b1f;box-shadow:6px 6px 0 #1b1b1f;padding:24px 28px;max-width:520px\"><b>{}</b><p>{esc}</p></div>",
        if ok { "Connected" } else { "Didn't connect" }
    );
    write!(s, "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len())
}

fn handle<R: Runtime>(mut s: TcpStream, app: &AppHandle<R>, token: &str) -> std::io::Result<()> {
    s.set_read_timeout(Some(Duration::from_secs(3)))?;
    let mut buf = Vec::new();
    let mut chunk = [0u8; 4096];
    let head_end = loop {
        let n = s.read(&mut chunk)?;
        if n == 0 { return Ok(()); }
        buf.extend_from_slice(&chunk[..n]);
        if let Some(i) = buf.windows(4).position(|w| w == b"\r\n\r\n") { break i + 4; }
        if buf.len() > 16_384 { return reply(&mut s, 413, json!({"error": "headers too large"})); }
    };
    let head = String::from_utf8_lossy(&buf[..head_end]).to_string();
    let mut lines = head.lines();
    let request = lines.next().unwrap_or("");
    let header = |name: &str| {
        head.lines().skip(1).find_map(|l| {
            let (k, v) = l.split_once(':')?;
            k.trim().eq_ignore_ascii_case(name).then(|| v.trim().to_string())
        })
    };
    // Spotify sends the browser back here after sign-in (a normal page load: no Origin header)
    if let Some(q) = request.strip_prefix("GET /spotify/callback?").and_then(|r| r.split_whitespace().next()) {
        let q = q.to_string();
        return match crate::spotify::finish_login(&q) {
            Ok(t) => { let _ = app.emit("spotify-connected", true); reply_page(&mut s, true, &t) }
            Err(e) => reply_page(&mut s, false, &e),
        };
    }
    if header("origin").is_some() {
        return reply(&mut s, 403, json!({"error": "requests from web pages are not accepted"}));
    }
    let (method, path) = { let mut p = request.split_whitespace(); (p.next().unwrap_or(""), p.next().unwrap_or("")) };
    match (method, path) {
        ("GET", "/health") => reply(&mut s, 200, json!({"ok": true, "app": "YuPe Company"})),
        ("POST", "/notify") => {
            let given = header("authorization").unwrap_or_default();
            let given = given.strip_prefix("Bearer ").unwrap_or("");
            // constant-time compare
            let ok = given.len() == token.len() && given.bytes().zip(token.bytes()).fold(0u8, |a, (x, y)| a | (x ^ y)) == 0;
            if !ok {
                return reply(&mut s, 401, json!({"error": "wrong or missing token (see notify.json)"}));
            }
            let len: usize = header("content-length").and_then(|v| v.parse().ok()).unwrap_or(0);
            if len > 16_384 { return reply(&mut s, 413, json!({"error": "message too long"})); }
            let mut body = buf[head_end..].to_vec();
            while body.len() < len {
                let n = s.read(&mut chunk)?;
                if n == 0 { break; }
                body.extend_from_slice(&chunk[..n]);
            }
            let v: Value = match serde_json::from_slice(&body[..len.min(body.len())]) {
                Ok(v) => v,
                Err(_) => return reply(&mut s, 400, json!({"error": "body must be JSON: {\"message\": \"...\"}"})),
            };
            let clip = |k: &str, max: usize| v[k].as_str().map(|t| t.trim().chars().take(max).collect::<String>()).filter(|t| !t.is_empty());
            let Some(message) = clip("message", 1500) else {
                return reply(&mut s, 400, json!({"error": "\"message\" is required"}));
            };
            let status = clip("status", 10).map(|t| t.to_lowercase()).filter(|t| ["done", "failed", "info"].contains(&t.as_str())).unwrap_or("info".into());
            let payload = json!({ "message": message, "from": clip("from", 60).unwrap_or("a program".into()), "status": status });
            app.emit("agent-notify", payload).map_err(|e| std::io::Error::other(e.to_string()))?;
            reply(&mut s, 200, json!({"ok": true, "queued": true}))
        }
        _ => reply(&mut s, 404, json!({"error": "use POST /notify"})),
    }
}
