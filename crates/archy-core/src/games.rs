//! Telling a game from any other fullscreen program.
//!
//! Covering the whole screen isn't enough (AI chats, browsers and Task Manager do
//! that too), so a program needs a sign that it is a game: its name, the folder it
//! is installed in, the engine files beside it, or Windows' own list of games.

use std::path::Path;

use windows::core::{w, HSTRING, PWSTR};
use windows::Win32::System::Registry::{
    RegCloseKey, RegEnumKeyExW, RegGetValueW, RegOpenKeyExW, HKEY, HKEY_CURRENT_USER, KEY_READ, RRF_RT_REG_SZ,
};

/// Games and emulators whose folder says nothing (own installers, portable copies).
const GAME_EXES: &[&str] = &[
    "RobloxPlayerBeta.exe",
    "javaw.exe", // Minecraft Java and most of its launchers
    "Minecraft.Windows.exe",
    "cs2.exe",
    "csgo.exe",
    "hl2.exe",
    "League of Legends.exe",
    "Overwatch.exe",
    "Wow.exe",
    "WowClassic.exe",
    "Hearthstone.exe",
    "Diablo IV.exe",
    "GTA5.exe",
    "GTA5_Enhanced.exe",
    "FiveM_GTAProcess.exe",
    "RDR2.exe",
    "r5apex.exe",
    "r5apex_dx12.exe",
    "cod.exe",
    "RainbowSix.exe",
    "EscapeFromTarkov.exe",
    "GenshinImpact.exe",
    "StarRail.exe",
    "ZenlessZoneZero.exe",
    "osu!.exe",
    "geometrydash.exe",
    "Terraria.exe",
    "FortniteClient-Win64-Shipping.exe",
    "VALORANT-Win64-Shipping.exe",
    "dolphin.exe",
    "pcsx2-qt.exe",
    "rpcs3.exe",
    "ryujinx.exe",
    "retroarch.exe",
    "cemu.exe",
    "ppssppwindows64.exe",
    "duckstation-qt-x64-releaseltcg.exe",
    "HD-Player.exe", // BlueStacks
    "dnplayer.exe",  // LDPlayer
];

/// Unreal Engine's name for every finished game build.
const UNREAL_SUFFIX: &str = "-shipping.exe";

/// Folders that stores and launchers install games into (lowercase, whole path parts).
const GAME_FOLDERS: &[&str] = &[
    r"\steamapps\common\",
    r"\epic games\",
    r"\riot games\",
    r"\xboxgames\",
    r"\gog games\",
    r"\gog galaxy\games\",
    r"\ea games\",
    r"\origin games\",
    r"\ubisoft game launcher\games\",
    r"\rockstar games\",
    r"\hoyoplay\games\",
    r"\roblox\versions\",
    r"\.minecraft\",
    r"\itch\apps\",
    r"\games\",
];

/// Files that game engines and store SDKs put beside the program.
const GAME_FILES: &[&str] =
    &["UnityPlayer.dll", "GameAssembly.dll", "steam_api64.dll", "steam_api.dll", "EOSSDK-Win64-Shipping.dll", "data.win"];

/// Launchers that Windows lists as games, whose file name is too common to exclude by itself.
const LISTED_LAUNCHERS: &[&str] = &[r"\play games\current\client\"];

/// Whether `exe` shows any sign of being a game. `path` is unknown when anti-cheat
/// hides the process. Reads the registry and the disk: remember the answer.
pub fn looks_like_game(exe: &str, path: Option<&str>) -> bool {
    named_or_placed(exe, path) || path.is_some_and(has_game_files) || listed(exe, path, &windows_games())
}

fn named_or_placed(exe: &str, path: Option<&str>) -> bool {
    if GAME_EXES.iter().any(|g| g.eq_ignore_ascii_case(exe)) || exe.to_ascii_lowercase().ends_with(UNREAL_SUFFIX) {
        return true;
    }
    path.is_some_and(|p| {
        let p = p.to_lowercase().replace('/', r"\");
        GAME_FOLDERS.iter().any(|f| p.contains(f))
    })
}

fn has_game_files(path: &str) -> bool {
    Path::new(path).parent().is_some_and(|dir| GAME_FILES.iter().any(|f| dir.join(f).exists()))
}

/// On Windows' list: the same program, or the same file name when the path is hidden.
fn listed(exe: &str, path: Option<&str>, games: &[String]) -> bool {
    let launcher = |g: &str| LISTED_LAUNCHERS.iter().any(|l| g.to_lowercase().contains(l));
    games.iter().filter(|g| !launcher(g)).any(|g| match path {
        Some(p) => g.eq_ignore_ascii_case(p),
        None => g.rsplit(['\\', '/']).next().is_some_and(|n| n.eq_ignore_ascii_case(exe)),
    })
}

/// Full paths of the programs Windows' Game Bar has recognised as games on this PC.
fn windows_games() -> Vec<String> {
    let mut out = Vec::new();
    let mut root = HKEY::default();
    let opened = unsafe {
        RegOpenKeyExW(HKEY_CURRENT_USER, w!(r"System\GameConfigStore\Children"), None, KEY_READ, &mut root)
    };
    if opened.is_err() {
        return out; // Game Bar never ran here
    }
    for i in 0.. {
        let mut name = [0u16; 256];
        let mut len = name.len() as u32;
        let next = unsafe { RegEnumKeyExW(root, i, Some(PWSTR(name.as_mut_ptr())), &mut len, None, None, None, None) };
        if next.is_err() {
            break;
        }
        let key = HSTRING::from_wide(&name[..len as usize]);
        let mut buf = [0u16; 1024];
        let mut size = std::mem::size_of_val(&buf) as u32;
        let read = unsafe {
            RegGetValueW(
                root,
                &key,
                w!("MatchedExeFullPath"),
                RRF_RT_REG_SZ,
                None,
                Some(buf.as_mut_ptr() as *mut _),
                Some(&mut size),
            )
        };
        let len = buf.iter().position(|&c| c == 0).unwrap_or(0);
        if read.is_ok() && len > 0 {
            out.push(String::from_utf16_lossy(&buf[..len]));
        }
    }
    unsafe {
        let _ = RegCloseKey(root);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn games_are_known_by_name_or_folder() {
        for (exe, path) in [
            ("cs2.exe", None),
            ("JAVAW.EXE", Some(r"C:\Program Files\Java\bin\javaw.exe")),
            ("Palworld-Win64-Shipping.exe", None),
            ("Lethal Company.exe", Some(r"D:\SteamLibrary\steamapps\common\Lethal Company\Lethal Company.exe")),
            ("thing.exe", Some(r"D:\Games\Thing\thing.exe")),
        ] {
            assert!(named_or_placed(exe, path), "{exe}");
        }
    }

    #[test]
    fn other_apps_are_not() {
        for (exe, path) in [
            ("Gemini.exe", Some(r"C:\Users\me\AppData\Local\Google\Gemini\Gemini.exe")),
            ("Taskmgr.exe", Some(r"C:\Windows\System32\Taskmgr.exe")),
            ("arke.exe", Some(r"C:\Users\me\AppData\Local\arke\arke.exe")),
            ("client.exe", Some(r"C:\Program Files\Google\Play Games\current\client.exe")),
            ("unknown.exe", None),
        ] {
            assert!(!named_or_placed(exe, path), "{exe}");
        }
    }

    #[test]
    fn windows_list_matches_the_path_or_the_name_when_hidden() {
        let list = vec![r"D:\Blood\BloodStrike.exe".to_string()];
        assert!(listed("BloodStrike.exe", Some(r"d:\blood\bloodstrike.exe"), &list));
        assert!(!listed("BloodStrike.exe", Some(r"C:\Other\BloodStrike.exe"), &list));
        assert!(listed("bloodstrike.exe", None, &list));
        assert!(!listed("Strike.exe", None, &list));
        assert!(!listed("Strike.exe", None, &[]));
        let play = r"C:\Program Files\Google\Play Games\current\client\client.exe";
        assert!(!listed("client.exe", Some(play), &[play.to_string()]), "a launcher");
    }

    #[test]
    fn engine_files_beside_the_program_count() {
        let dir = std::env::temp_dir().join(format!("archy-games-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let exe = dir.join("Muck.exe").to_string_lossy().into_owned();
        assert!(!has_game_files(&exe));
        std::fs::write(dir.join("UnityPlayer.dll"), b"").unwrap();
        assert!(has_game_files(&exe));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// cargo test -p archy-core reads_windows_games -- --ignored --nocapture
    #[test]
    #[ignore = "needs a PC where Game Bar has seen games"]
    fn reads_windows_games() {
        let start = std::time::Instant::now();
        let games = windows_games();
        println!("{} games in {:?}: {games:#?}", games.len(), start.elapsed());
        assert!(!games.is_empty());
        assert!(looks_like_game("renamed.exe", Some(&games[0])));
        assert!(!looks_like_game("notepad.exe", Some(r"C:\Windows\System32\notepad.exe")));
    }
}
