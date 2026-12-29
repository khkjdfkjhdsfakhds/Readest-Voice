use std::{
    env, fs,
    path::{Path, PathBuf},
    process::Command,
};

fn main() {
    println!("cargo:rerun-if-changed=../extensions/windows-thumbnail/src");
    let target_os = env::var("CARGO_CFG_TARGET_OS").unwrap_or_default();
    if target_os == "windows" && !is_voice_app_local_env() {
        build_windows_thumbnail();
    }
    if target_os == "android" {
        // The APK ships the library stripped (see gen/android/app/build.gradle.kts),
        // so Sentry symbolicates Rust panics from the debug files CI uploads. It
        // matches them to the crashing library by build id, and the NDK linker
        // emits none by default.
        println!("cargo:rustc-link-arg=-Wl,--build-id=sha1");
    }

    propagate_voice_build_flags();
    propagate_sentry_dsn();
    propagate_app_version();
    if target_os == "macos" && is_voice_app_local_env() {
        build_quick_read_mac_swift();
    }

    // Gradle invokes Cargo again after the CLI builds the first ABI. Generate
    // the embedded assets before rustc starts so they aren't newer than the
    // library when Cargo checks it a second time.
    let mut attributes = tauri_build::Attributes::new();
    if target_os == "android" && !tauri_build::is_dev() {
        attributes = attributes.codegen(tauri_build::CodegenContext::new());
    }

    // Declare the app's own (non-plugin) commands in the ACL app manifest.
    // Since tauri 2.11, IPC from remote origins is always subject to ACL
    // resolution (upstream #15266); without a manifest the app commands have
    // no ACL entries at all and remote pages get "not allowed. Plugin not
    // found". The webdriver test harness serves the vitest tester page from
    // its own port, which is a remote origin, so it needs these permissions
    // granted via capabilities (see capabilities/webdriver-remote.json).
    // With a manifest defined, LOCAL windows also resolve app commands
    // through the ACL, so capabilities/default.json must grant them too.
    // Keep this list in sync with the generate_handler! list in lib.rs.
    tauri_build::try_build(
        attributes.app_manifest(tauri_build::AppManifest::new().commands(&[
            "start_server",
            "download_file",
            "cancel_download",
            "upload_file",
            "get_environment_variable",
            "get_executable_dir",
            "reveal_item_in_dir",
            "set_webview_info",
            "get_webview_version",
            "is_updater_disabled",
            "allow_paths_in_scopes",
            "claim_playback_owner",
            "release_playback_owner",
            "quick_read_ready",
            "quick_read_voice_feedback",
            "quick_read_settings_navigation",
            "quick_read_refresh_local_voices",
            "quick_read_system_voices",
            "quick_read_synthesize_system_speech",
            "quick_read_cancel_system_speech",
            "quick_read_request_state",
            "quick_read_get_billing_state",
            "quick_read_confirm_cloud",
            "quick_read_set_billing_state",
            "quick_read_clear_billing_state",
            "quick_read_cancel_dispatch",
            "quick_read_dispatch",
            "quick_read_claim_playback",
            "quick_read_sync_state",
            "quick_read_sync_settings",
            "quick_read_sync_voices",
            "quick_read_cache_control",
            "quick_read_cache_read",
            "quick_read_cache_write",
            "quick_read_sync_highlight",
            "quick_read_trigger",
            "quick_read_extract_next_reply",
            "quick_read_get_ax_status",
            "quick_read_prompt_ax_permission",
            "quick_read_open_ax_settings",
            "quick_read_play_earcon",
            "quick_read_get_hotkey_status",
            "quick_read_open_main_window",
            "optimize_cover_thumbnails",
            "get_explorer_thumbnails_enabled",
            "set_explorer_thumbnails_enabled",
            "get_tray_settings",
            "set_tray_settings",
            "set_tray_labels",
            "closes_to_tray",
            "read_dir",
            "write_file_atomic",
            "write_backup_zip",
            "tts_write_pack",
            "extract_backup_zip",
            "parse_epub_metadata",
            "extract_epub_cover_full",
            "parse_epub_full",
            "get_comic_page_sizes",
            "parse_mobi_metadata",
            "extract_mobi_cover_full",
            "parse_pdf_metadata",
            "render_pdf_cover",
            "auth_with_safari",
            "start_apple_sign_in",
            "set_traffic_lights",
            "set_window_title",
            "show_lookup_popover",
            "update_book_presence",
            "clear_book_presence",
            "clip_url",
            "open_web_browser",
            "fetch_web_browser_resource",
            "get_media_proxy_base",
            "get_media_file_url",
            "set_web_browser_status",
            "extract_web_browser_archive",
            "spawn_fresh_browser",
            "verify_update_signature",
            "install_nightly_update",
            "localsend_start",
            "localsend_stop",
            "localsend_get_status",
            "localsend_list_devices",
            "localsend_announce",
            "localsend_set_discoverable",
            "localsend_is_alive",
            "localsend_respond",
            "localsend_cancel_receive",
            "localsend_send_files",
            "localsend_cancel_send",
        ])),
    )
    .expect("failed to run tauri-build");
}

/// Bake the app version from `package.json` into the crate as `READEST_APP_VERSION`
/// (read back via `option_env!`). Sentry keys its release/environment off this
/// rather than `CARGO_PKG_VERSION`, because the crate version in `Cargo.toml` is
/// not kept in sync with the app version (and only `package.json` carries the
/// nightly `-YYYYMMDDHH` stamp). Absent/unparseable => unset, so the Rust code
/// falls back to the crate version.
fn propagate_app_version() {
    let package_json = PathBuf::from(env::var("CARGO_MANIFEST_DIR").unwrap())
        .join("..")
        .join("package.json");
    println!("cargo:rerun-if-changed={}", package_json.display());

    if let Some(version) = read_json_string_field(&package_json, "version") {
        println!("cargo:rustc-env=READEST_APP_VERSION={version}");
    }
}

/// Read a top-level `"key": "value"` string from a JSON file without pulling in a
/// JSON parser. Returns the first match; `None` if the file/key is absent or the
/// value is empty. `package.json`'s own `"version"` is the first `"version"` key.
fn read_json_string_field(path: &Path, key: &str) -> Option<String> {
    let contents = fs::read_to_string(path).ok()?;
    let needle = format!("\"{key}\"");
    for line in contents.lines() {
        let Some(rest) = line.trim_start().strip_prefix(&needle) else {
            continue;
        };
        let value = rest
            .trim_start()
            .strip_prefix(':')?
            .trim()
            .trim_end_matches(',')
            .trim()
            .trim_matches('"');
        if !value.is_empty() {
            return Some(value.to_string());
        }
    }
    None
}

/// Recognizes both the Voice build flag and a standalone Voice Tauri config.
fn is_voice_app_local_env() -> bool {
    env::var("NEXT_PUBLIC_VOICE_APP_LOCAL").as_deref() == Ok("true")
        || env::var("TAURI_CONFIG")
            .ok()
            .and_then(|value| serde_json::from_str::<serde_json::Value>(&value).ok())
            .is_some_and(|config| config["identifier"] == "com.readest.voice.local")
}

/// Bake Readest Voice / updater-disable flags at compile time via
/// `cargo:rustc-env` so Finder launches (which carry no shell environment
/// variables) still keep the upstream auto-updater disabled. Always emits an
/// explicit `true`/`false` value so stale shell env vars cannot leak across
/// builds.
fn propagate_voice_build_flags() {
    println!("cargo::rustc-check-cfg=cfg(readest_voice_local)");
    println!("cargo:rerun-if-env-changed=NEXT_PUBLIC_VOICE_APP_LOCAL");
    println!("cargo:rerun-if-env-changed=TAURI_CONFIG");
    println!("cargo:rerun-if-env-changed=READEST_DISABLE_UPDATER");
    let voice_local = is_voice_app_local_env();
    let disable_updater = voice_local
        || env::var("READEST_DISABLE_UPDATER")
            .ok()
            .is_some_and(|v| !v.is_empty() && v != "0" && !v.eq_ignore_ascii_case("false"));
    if voice_local {
        println!("cargo:rustc-cfg=readest_voice_local");
    }
    println!(
        "cargo:rustc-env=READEST_VOICE_APP_LOCAL={}",
        if voice_local { "true" } else { "false" }
    );
    println!(
        "cargo:rustc-env=READEST_BUILD_DISABLE_UPDATER={}",
        if disable_updater { "true" } else { "false" }
    );
}

fn build_quick_read_mac_swift() {
    let manifest_dir = PathBuf::from(env::var("CARGO_MANIFEST_DIR").unwrap());
    let sources_dir = manifest_dir
        .join("swift")
        .join("QuickReadMac")
        .join("Sources");
    println!("cargo:rerun-if-changed={}", sources_dir.display());

    let mut swift_files: Vec<PathBuf> = fs::read_dir(&sources_dir)
        .expect("Failed to read swift/QuickReadMac/Sources")
        .filter_map(|e| e.ok().map(|entry| entry.path()))
        .filter(|p| p.extension().and_then(|e| e.to_str()) == Some("swift"))
        .collect();
    swift_files.sort();
    for file in &swift_files {
        println!("cargo:rerun-if-changed={}", file.display());
    }

    let out_dir = PathBuf::from(env::var("OUT_DIR").unwrap());
    let lib_path = out_dir.join("libQuickReadMac.a");

    let target_arch = env::var("CARGO_CFG_TARGET_ARCH").unwrap_or_else(|_| "aarch64".into());
    let swift_arch = if target_arch == "x86_64" {
        "x86_64"
    } else {
        "arm64"
    };
    let deployment = env::var("MACOSX_DEPLOYMENT_TARGET").unwrap_or_else(|_| "13.0".into());
    let swift_target = format!("{swift_arch}-apple-macosx{deployment}");

    let sdk_output = Command::new("xcrun")
        .args(["--show-sdk-path"])
        .output()
        .expect("Failed to query macOS SDK path via xcrun");
    let sdk_path = String::from_utf8_lossy(&sdk_output.stdout)
        .trim()
        .to_string();

    let module_cache = out_dir.join("quick-read-swift-modules");
    let mut cmd = Command::new("swiftc");
    cmd.args([
        "-swift-version",
        "5",
        "-parse-as-library",
        "-emit-library",
        "-static",
        "-module-cache-path",
        module_cache
            .to_str()
            .expect("valid Swift module cache path"),
        "-module-name",
        "QuickReadMac",
        "-target",
        &swift_target,
        "-sdk",
        &sdk_path,
        "-O",
    ]);
    for file in &swift_files {
        cmd.arg(file);
    }
    cmd.arg("-o").arg(&lib_path);

    let status = cmd
        .status()
        .expect("Failed to invoke swiftc for QuickReadMac");
    if !status.success() {
        panic!("swiftc failed compiling QuickReadMac static library");
    }

    println!("cargo:rustc-link-search=native={}", out_dir.display());
    println!("cargo:rustc-link-lib=static=QuickReadMac");
    for fw in [
        "AppKit",
        "ApplicationServices",
        "AVFoundation",
        "Carbon",
        "CoreAudio",
        "CryptoKit",
        "Foundation",
        "LocalAuthentication",
        "Security",
    ] {
        println!("cargo:rustc-link-lib=framework={fw}");
    }
    for fw in [
        "SwiftUI",
        "NaturalLanguage",
        "CoreServices",
        "Translation",
        "_Translation_SwiftUI",
    ] {
        if Path::new(&sdk_path)
            .join("System/Library/Frameworks")
            .join(format!("{fw}.framework"))
            .exists()
        {
            println!("cargo:rustc-link-arg=-Wl,-weak_framework,{fw}");
        }
    }
    println!("cargo:rustc-link-search=native=/usr/lib/swift");
    println!("cargo:rustc-link-arg=-Wl,-rpath,/usr/lib/swift");

    // Link Swift toolchain resource dir so ld64 resolves Swift standard library symbols cleanly
    if let Ok(tc_out) = Command::new("xcrun").args(["--find", "swiftc"]).output() {
        let swiftc_path = PathBuf::from(String::from_utf8_lossy(&tc_out.stdout).trim().to_string());
        if let Some(lib_dir) = swiftc_path
            .parent()
            .and_then(|p| p.parent())
            .map(|p| p.join("lib").join("swift").join("macosx"))
        {
            if lib_dir.exists() {
                println!("cargo:rustc-link-search=native={}", lib_dir.display());
            }
        }
    }
}

/// Bake the Sentry DSN into the crate at build time via `cargo:rustc-env`, so
/// `option_env!("SENTRY_DSN")` (and, on iOS, the `readest_sentry_dsn` FFI) sees
/// it. Precedence: an existing `SENTRY_DSN` in the environment (CI secret / shell
/// export) wins; otherwise fall back to the gitignored `.env.local`, then `.env`,
/// at the app root. Absent everywhere => unset, so reporting stays disabled for
/// local and fork builds. `rerun-if-*` makes cargo recompile when the value or
/// the dotenv files change (avoiding a stale baked-in value).
///
/// Debug builds never bake a DSN, whatever the environment or the dotenv files
/// say. `tauri dev` and `tauri ios dev` serve the app from the dev server, which
/// puts the page on a different origin than Tauri's IPC custom protocol, so every
/// report the injected `@sentry/browser` sends over that bridge fails -- and each
/// failure logs an error that Sentry turns into another report, which spins until
/// the WebView is too busy to render. The DSN is cleared rather than merely left
/// unset because `option_env!` would otherwise still see a `SENTRY_DSN` exported
/// in the developer's shell.
fn propagate_sentry_dsn() {
    println!("cargo:rerun-if-env-changed=SENTRY_DSN");
    let app_dir = PathBuf::from(env::var("CARGO_MANIFEST_DIR").unwrap()).join("..");
    let env_local = app_dir.join(".env.local");
    let env_file = app_dir.join(".env");

    if is_voice_app_local_env() || env::var("PROFILE").as_deref() != Ok("release") {
        println!("cargo:rustc-env=SENTRY_DSN=");
        return;
    }
    // Only a release build reads the dotenv files. Cargo counts a watched file
    // that does not exist as changed, so watching the usually absent
    // `.env.local` recompiled the crate on every build.
    for file in [&env_local, &env_file] {
        if file.exists() {
            println!("cargo:rerun-if-changed={}", file.display());
        }
    }

    let dsn = env::var("SENTRY_DSN")
        .ok()
        .filter(|v| !v.is_empty())
        .or_else(|| read_env_value(&env_local, "SENTRY_DSN"))
        .or_else(|| read_env_value(&env_file, "SENTRY_DSN"));

    if let Some(dsn) = dsn {
        println!("cargo:rustc-env=SENTRY_DSN={dsn}");
    }
}

/// Read a single `KEY=value` from a dotenv-style file, skipping blank lines and
/// `#` comments and stripping surrounding quotes. `None` if the file/key is
/// absent or the value is empty.
fn read_env_value(path: &Path, key: &str) -> Option<String> {
    let contents = fs::read_to_string(path).ok()?;
    for line in contents.lines() {
        let line = line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        if let Some(value) = line
            .strip_prefix(key)
            .and_then(|rest| rest.trim_start().strip_prefix('='))
        {
            let value = value.trim().trim_matches(|c| c == '"' || c == '\'');
            if !value.is_empty() {
                return Some(value.to_string());
            }
        }
    }
    None
}

fn build_windows_thumbnail() {
    let manifest_dir = PathBuf::from(env::var("CARGO_MANIFEST_DIR").unwrap());
    let dll_crate_dir = manifest_dir
        .join("..")
        .join("extensions")
        .join("windows-thumbnail");
    let dll_crate_manifest = dll_crate_dir.join("Cargo.toml");
    let dll_target_dir = dll_crate_dir.join("target");
    let profile = env::var("PROFILE").unwrap_or_else(|_| "debug".into());

    let mut cmd = Command::new(env::var("CARGO").unwrap_or("cargo".into()));
    // --target-dir overrides a custom CARGO_TARGET_DIR, CARGO_BUILD_TARGET_DIR or
    // build.target-dir. Sharing that dir with the outer build would wait forever on its
    // lock, and the DLL is looked up below under the crate's own target dir.
    cmd.arg("build")
        .arg("--package")
        .arg("windows_thumbnail")
        .arg("--manifest-path")
        .arg(&dll_crate_manifest)
        .arg("--target-dir")
        .arg(&dll_target_dir);

    if profile == "release" {
        cmd.arg("--release");
    }

    let target_triple = env::var("TARGET").unwrap_or_default();
    let host_triple = env::var("HOST").unwrap_or_default();
    if !target_triple.is_empty() && target_triple != host_triple {
        cmd.arg("--target").arg(&target_triple);
    }

    let status = cmd
        .status()
        .expect("Failed to run cargo build for windows_thumbnail");
    if !status.success() {
        panic!("Failed to build windows_thumbnail DLL");
    }

    let dll_name = "windows_thumbnail.dll";
    let candidate_paths = [
        dll_crate_dir.join("target").join(&profile).join(dll_name),
        dll_crate_dir
            .join("target")
            .join(&target_triple)
            .join(&profile)
            .join(dll_name),
    ];

    let dll_src = candidate_paths
        .iter()
        .find(|p| p.exists())
        .expect("Failed to find built windows_thumbnail DLL");

    let dll_dest = &dll_crate_dir.join("target").join(dll_name);

    fs::copy(dll_src, dll_dest).expect("Failed to copy windows_thumbnail DLL");
    println!("cargo:rerun-if-changed={}", dll_dest.display());
}
