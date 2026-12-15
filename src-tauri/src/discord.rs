//! Discord Rich Presence: the "Playing YuPe Company · Studying · with Yu" line on the user's Discord profile.
//!
//! Talks to the Discord desktop app over its local named pipe (\\.\pipe\discord-ipc-0..9), the same way games do.
//! Needs an Application ID from discord.com/developers (the app's name is what Discord shows after "Playing").
//! Only what the frontend passes in `activity` is sent: a short label, never chat text.
//! The status disappears by itself when this app closes (Discord drops it with the pipe).

use serde_json::{json, Value};
use std::io::{Read, Write};
use std::sync::mpsc::{channel, Sender};
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

type Job = (String, Option<Value>, Sender<Result<String, String>>);

fn worker() -> &'static Mutex<Sender<Job>> {
    static W: OnceLock<Mutex<Sender<Job>>> = OnceLock::new();
    W.get_or_init(|| {
        let (tx, rx) = channel::<Job>();
        std::thread::spawn(move || {
            let mut conn: Option<(std::fs::File, String)> = None;
            for (client_id, activity, reply) in rx {
                let mut r = send(&mut conn, &client_id, &activity);
                if r.is_err() && conn.is_none() {
                    r = send(&mut conn, &client_id, &activity); // pipe went stale (Discord restarted): one fresh try
                }
                let _ = reply.send(r);
            }
        });
        Mutex::new(tx)
    })
}

fn frame(op: u32, body: &Value) -> Vec<u8> {
    let b = body.to_string().into_bytes();
    let mut v = Vec::with_capacity(8 + b.len());
    v.extend_from_slice(&op.to_le_bytes());
    v.extend_from_slice(&(b.len() as u32).to_le_bytes());
    v.extend_from_slice(&b);
    v
}

fn read_frame(f: &mut std::fs::File) -> Result<(u32, Value), String> {
    let mut h = [0u8; 8];
    f.read_exact(&mut h).map_err(|e| e.to_string())?;
    let op = u32::from_le_bytes(h[0..4].try_into().unwrap());
    let len = u32::from_le_bytes(h[4..8].try_into().unwrap()) as usize;
    if len > 1 << 20 {
        return Err("bad frame from Discord".into());
    }
    let mut b = vec![0u8; len];
    f.read_exact(&mut b).map_err(|e| e.to_string())?;
    Ok((op, serde_json::from_slice(&b).unwrap_or(Value::Null)))
}

fn connect(client_id: &str) -> Result<std::fs::File, String> {
    let mut last = "Discord isn't running (or is the web version)".to_string();
    for i in 0..10 {
        let Ok(mut f) = std::fs::OpenOptions::new().read(true).write(true).open(format!(r"\\.\pipe\discord-ipc-{i}")) else { continue };
        f.write_all(&frame(0, &json!({ "v": 1, "client_id": client_id }))).map_err(|e| e.to_string())?;
        match read_frame(&mut f)? {
            (1, v) if v["evt"] == "READY" => return Ok(f),
            (_, v) => last = format!("Discord refused: {}", v["message"].as_str().or(v["data"]["message"].as_str()).unwrap_or("check the Application ID")),
        }
    }
    Err(last)
}

fn send(conn: &mut Option<(std::fs::File, String)>, client_id: &str, activity: &Option<Value>) -> Result<String, String> {
    if conn.as_ref().is_some_and(|(_, id)| id != client_id) {
        *conn = None; // Application ID changed in Settings
    }
    if conn.is_none() {
        if activity.is_none() {
            return Ok("cleared".into()); // nothing showing, nothing to clear
        }
        *conn = Some((connect(client_id)?, client_id.to_string()));
    }
    let (f, _) = conn.as_mut().unwrap();
    let nonce = format!("{}", std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0));
    let msg = json!({ "cmd": "SET_ACTIVITY", "args": { "pid": std::process::id(), "activity": activity }, "nonce": nonce });
    let r = f.write_all(&frame(1, &msg)).map_err(|e| e.to_string()).and_then(|_| read_frame(f));
    match r {
        Ok((_, v)) if v["evt"] == "ERROR" => Err(format!("Discord: {}", v["data"]["message"].as_str().unwrap_or("error"))),
        Ok(_) => Ok(if activity.is_some() { "shown".into() } else { "cleared".into() }),
        Err(e) => {
            *conn = None;
            Err(format!("lost Discord ({e})"))
        }
    }
}

/// Show `activity` (Discord's activity object) on the user's profile, or clear it with null.
#[tauri::command]
pub async fn discord_presence(client_id: String, activity: Option<Value>) -> Result<String, String> {
    let client_id = client_id.trim().to_string();
    if !client_id.chars().all(|c| c.is_ascii_digit()) || !(17..=20).contains(&client_id.len()) {
        return Err("that isn't a Discord Application ID (17–20 digits, from your app's General Information page)".into());
    }
    let (tx, rx) = channel();
    worker().lock().unwrap().send((client_id, activity, tx)).map_err(|_| "Discord worker stopped".to_string())?;
    tauri::async_runtime::spawn_blocking(move || rx.recv_timeout(Duration::from_secs(6)).unwrap_or_else(|_| Err("Discord didn't answer".into())))
        .await
        .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    #[test]
    fn frame_layout() {
        let f = super::frame(1, &serde_json::json!({"a": 1}));
        assert_eq!(&f[0..4], &1u32.to_le_bytes());
        assert_eq!(&f[4..8], &7u32.to_le_bytes());
        assert_eq!(&f[8..], br#"{"a":1}"#);
    }
}
