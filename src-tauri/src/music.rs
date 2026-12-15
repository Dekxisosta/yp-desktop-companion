//! Music and volume through Windows' own APIs:
//! - the media session Windows shows in its volume flyout (Spotify, browsers, most players): what's playing,
//!   play / pause / next / previous;
//! - the speakers' master volume (exact %, mute);
//! - the music app's own volume in the Windows mixer, so "turn the music down" leaves Yu's voice alone.
//! Every call runs on its own thread with COM set up (WinRT waits must not run on the UI thread).

#[cfg(windows)]
mod imp {
    use windows::core::Interface;
    use windows::Media::Control::{
        GlobalSystemMediaTransportControlsSession as Session, GlobalSystemMediaTransportControlsSessionManager as Manager,
        GlobalSystemMediaTransportControlsSessionPlaybackStatus as Status,
    };
    use windows::Win32::Foundation::CloseHandle;
    use windows::Win32::Media::Audio::Endpoints::IAudioEndpointVolume;
    use windows::Win32::Media::Audio::{
        eConsole, eRender, IAudioSessionControl2, IAudioSessionManager2, IMMDevice, IMMDeviceEnumerator, ISimpleAudioVolume, MMDeviceEnumerator,
    };
    use windows::Win32::System::Com::{CoCreateInstance, CoInitializeEx, CLSCTX_ALL, COINIT_MULTITHREADED};
    use windows::Win32::System::Threading::{OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION};

    type R<T> = Result<T, String>;
    fn e(x: windows::core::Error) -> String {
        x.message().to_string()
    }

    /// Run f on a fresh MTA thread.
    pub fn on_com<T: Send + 'static>(f: impl FnOnce() -> R<T> + Send + 'static) -> R<T> {
        std::thread::spawn(move || {
            unsafe {
                let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
            }
            f()
        })
        .join()
        .map_err(|_| "audio thread crashed".to_string())?
    }

    fn session() -> R<Session> {
        let mgr = Manager::RequestAsync().map_err(e)?.get().map_err(e)?;
        mgr.GetCurrentSession().map_err(|_| "nothing is playing music right now".to_string())
    }

    /// e.g. "Spotify.exe", "Chrome", "SpotifyAB.SpotifyMusic_zpdnekdrzrea0!Spotify" -> "spotify" / "chrome"
    fn app_key(aumid: &str) -> String {
        let s = aumid.rsplit('!').next().unwrap_or(aumid);
        let s = s.rsplit(['\\', '/']).next().unwrap_or(s);
        s.trim_end_matches(".exe").trim_end_matches(".EXE").to_lowercase()
    }

    /// {"title","artist","app","playing"} or None when nothing has a media session.
    pub fn now_playing() -> R<Option<(String, String, String, bool)>> {
        let s = match session() {
            Ok(s) => s,
            Err(_) => return Ok(None),
        };
        let p = s.TryGetMediaPropertiesAsync().map_err(e)?.get().map_err(e)?;
        let title = p.Title().map(|t| t.to_string()).unwrap_or_default();
        let artist = p.Artist().map(|t| t.to_string()).unwrap_or_default();
        let app = s.SourceAppUserModelId().map(|t| t.to_string()).unwrap_or_default();
        let playing = s.GetPlaybackInfo().and_then(|i| i.PlaybackStatus()).map(|st| st == Status::Playing).unwrap_or(false);
        if title.is_empty() && artist.is_empty() {
            return Ok(None);
        }
        Ok(Some((title, artist, app, playing)))
    }

    pub fn control(cmd: &str) -> R<String> {
        let s = session()?;
        let ok = match cmd {
            "play" => s.TryPlayAsync(),
            "pause" => s.TryPauseAsync(),
            "toggle" => s.TryTogglePlayPauseAsync(),
            "next" => s.TrySkipNextAsync(),
            "previous" => s.TrySkipPreviousAsync(),
            _ => return Err("music: play, pause, next or previous".into()),
        }
        .map_err(e)?
        .get()
        .map_err(e)?;
        if !ok {
            return Err("the player ignored it".into());
        }
        Ok(match cmd { "play" => "resumed the music", "pause" => "paused the music", "toggle" => "toggled play/pause", "next" => "skipped the track", _ => "went back a track" }.into())
    }

    fn device() -> R<IMMDevice> {
        unsafe {
            let en: IMMDeviceEnumerator = CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL).map_err(e)?;
            en.GetDefaultAudioEndpoint(eRender, eConsole).map_err(e)
        }
    }

    fn endpoint() -> R<IAudioEndpointVolume> {
        unsafe { device()?.Activate(CLSCTX_ALL, None).map_err(e) }
    }

    pub fn master_get() -> R<(f32, bool)> {
        let v = endpoint()?;
        unsafe { Ok((v.GetMasterVolumeLevelScalar().map_err(e)?, v.GetMute().map_err(e)?.as_bool())) }
    }

    pub fn master_set(level: Option<f32>, mute: Option<bool>) -> R<()> {
        let v = endpoint()?;
        unsafe {
            if let Some(l) = level {
                v.SetMasterVolumeLevelScalar(l.clamp(0.0, 1.0), std::ptr::null()).map_err(e)?;
                if l > 0.0 {
                    v.SetMute(false, std::ptr::null()).map_err(e)?;
                }
            }
            if let Some(m) = mute {
                v.SetMute(m, std::ptr::null()).map_err(e)?;
            }
        }
        Ok(())
    }

    fn process_name(pid: u32) -> String {
        unsafe {
            let Ok(h) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) else { return String::new() };
            let mut buf = [0u16; 512];
            let mut len = buf.len() as u32;
            let ok = QueryFullProcessImageNameW(h, PROCESS_NAME_WIN32, windows::core::PWSTR(buf.as_mut_ptr()), &mut len).is_ok();
            let _ = CloseHandle(h);
            if !ok {
                return String::new();
            }
            app_key(&String::from_utf16_lossy(&buf[..len as usize]))
        }
    }

    /// The mixer volume(s) of the app that's playing music (Spotify, a browser, ...).
    fn music_volumes() -> R<(String, Vec<ISimpleAudioVolume>)> {
        let key = session().ok().and_then(|s| s.SourceAppUserModelId().ok()).map(|a| app_key(&a.to_string())).unwrap_or_else(|| "spotify".into());
        let key = if key.contains("spotify") { "spotify".to_string() } else { key };
        unsafe {
            let mgr: IAudioSessionManager2 = device()?.Activate(CLSCTX_ALL, None).map_err(e)?;
            let list = mgr.GetSessionEnumerator().map_err(e)?;
            let mut out = Vec::new();
            for i in 0..list.GetCount().map_err(e)? {
                let Ok(c) = list.GetSession(i) else { continue };
                let Ok(c2) = c.cast::<IAudioSessionControl2>() else { continue };
                let name = c2.GetProcessId().map(process_name).unwrap_or_default();
                if !name.is_empty() && (name.contains(&key) || key.contains(&name)) {
                    if let Ok(v) = c.cast::<ISimpleAudioVolume>() {
                        out.push(v);
                    }
                }
            }
            if out.is_empty() {
                return Err(format!("couldn't find {key} in the volume mixer (is it playing?)"));
            }
            Ok((key, out))
        }
    }

    pub fn music_get() -> R<(String, f32)> {
        let (k, v) = music_volumes()?;
        unsafe { Ok((k, v[0].GetMasterVolume().map_err(e)?)) }
    }

    pub fn music_set(level: f32) -> R<String> {
        let (k, vs) = music_volumes()?;
        for v in vs {
            unsafe {
                v.SetMasterVolume(level.clamp(0.0, 1.0), std::ptr::null()).map_err(e)?;
                let _ = v.SetMute(false, std::ptr::null());
            }
        }
        Ok(k)
    }
}

/// "50", "50%", "up", "down", "+20", "-10", "mute", "unmute", "max" -> new level from the current one.
fn parse_level(arg: &str, current: f32) -> Result<f32, String> {
    let a = arg.trim().trim_end_matches('%').trim().to_lowercase();
    let step = 0.10;
    Ok(match a.as_str() {
        "up" | "louder" => current + step,
        "down" | "quieter" | "lower" => current - step,
        "max" | "full" => 1.0,
        "half" => 0.5,
        _ => {
            let n: f32 = a.trim_start_matches('+').parse().map_err(|_| format!("volume: a number from 0 to 100, up or down (got \"{arg}\")"))?;
            if a.starts_with('+') || a.starts_with('-') { current + n / 100.0 } else { n / 100.0 }
        }
    }
    .clamp(0.0, 1.0))
}

#[cfg(windows)]
pub fn system_volume(arg: &str) -> Result<String, String> {
    let arg = arg.to_string();
    imp::on_com(move || {
        let (cur, _) = imp::master_get()?;
        match arg.trim().to_lowercase().as_str() {
            "mute" => { imp::master_set(None, Some(true))?; return Ok("muted the PC".into()); }
            "unmute" => { imp::master_set(None, Some(false))?; return Ok("unmuted the PC".into()); }
            _ => {}
        }
        let l = parse_level(&arg, cur)?;
        imp::master_set(Some(l), None)?;
        Ok(format!("PC volume {}%", (l * 100.0).round()))
    })
}

#[cfg(windows)]
pub fn music_volume(arg: &str) -> Result<String, String> {
    let arg = arg.to_string();
    imp::on_com(move || {
        let (_, cur) = imp::music_get()?;
        let l = parse_level(&arg, cur)?;
        let app = imp::music_set(l)?;
        Ok(format!("{app} volume {}%", (l * 100.0).round()))
    })
}

#[cfg(windows)]
pub fn music(cmd: &str) -> Result<String, String> {
    let c = match cmd.trim().to_lowercase().as_str() {
        "play" | "resume" | "unpause" => "play",
        "pause" | "stop" => "pause",
        "toggle" | "playpause" | "play/pause" => "toggle",
        "next" | "skip" => "next",
        "previous" | "prev" | "back" => "previous",
        _ => return Err("music: play, pause, next or previous".into()),
    };
    imp::on_com(move || imp::control(c))
}

/// One line for Yu's prompt: what's playing and the volumes. Empty when nothing is known.
#[cfg(windows)]
pub fn status_line() -> String {
    imp::on_com(|| {
        let np = imp::now_playing()?;
        let (master, muted) = imp::master_get().unwrap_or((-1.0, false));
        let mut s = match &np {
            Some((t, a, app, playing)) => {
                let app = if app.to_lowercase().contains("spotify") { "Spotify".to_string() } else { app.trim_end_matches(".exe").to_string() };
                format!("Music: {} “{t}”{} on {app}.", if *playing { "playing" } else { "paused:" }, if a.is_empty() { String::new() } else { format!(" by {a}") })
            }
            None => "Music: nothing playing.".into(),
        };
        if master >= 0.0 {
            s.push_str(&format!(" PC volume {}%{}.", (master * 100.0).round(), if muted { " (muted)" } else { "" }));
        }
        if np.is_some() {
            if let Ok((app, v)) = imp::music_get() {
                s.push_str(&format!(" {app} volume {}%.", (v * 100.0).round()));
            }
        }
        Ok(s)
    })
    .unwrap_or_default()
}

#[cfg(not(windows))]
pub fn status_line() -> String { String::new() }

#[tauri::command]
pub fn music_status() -> String {
    status_line()
}

#[cfg(test)]
mod tests {
    use super::parse_level;
    #[test]
    fn levels() {
        assert_eq!(parse_level("30", 0.5).unwrap(), 0.3);
        assert_eq!(parse_level("30%", 0.5).unwrap(), 0.3);
        assert!((parse_level("up", 0.5).unwrap() - 0.6).abs() < 1e-6);
        assert!((parse_level("-20", 0.5).unwrap() - 0.3).abs() < 1e-6);
        assert_eq!(parse_level("150", 0.5).unwrap(), 1.0);
        assert!(parse_level("loud-ish", 0.5).is_err());
    }
    #[test]
    #[ignore]
    fn read_only_status() {
        println!("{}", super::status_line());
    }
}
