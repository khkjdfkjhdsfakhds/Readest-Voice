use super::quick_read;
use crate::allow_file_in_scopes;
use std::path::PathBuf;
use tauri::menu::MenuEvent;
use tauri::menu::{MenuItemBuilder, SubmenuBuilder, HELP_SUBMENU_ID};
use tauri::AppHandle;
use tauri::Emitter;
use tauri_plugin_opener::OpenerExt;

#[derive(Clone, serde::Serialize)]
#[allow(dead_code)]
struct OpenFilesPayload {
    files: Vec<String>,
}

pub fn setup_macos_menu(app: &AppHandle) -> tauri::Result<()> {
    let global_menu = app.menu().unwrap();

    if let Some(item) = global_menu.get(HELP_SUBMENU_ID) {
        global_menu.remove(&item)?;
    }

    let open_item = MenuItemBuilder::new("Open...")
        .id("open_file")
        .accelerator("Cmd+O")
        .build(app)?;

    if let Some(file_menu) = global_menu.items()?.iter().find(|item| {
        if let Some(submenu) = item.as_submenu() {
            submenu.text().ok().as_deref() == Some("File")
        } else {
            false
        }
    }) {
        if let Some(file_submenu) = file_menu.as_submenu() {
            file_submenu.insert(&open_item, 0)?;
        }
    }

    if quick_read::is_voice_bundle(app) {
        global_menu.append(
            &SubmenuBuilder::new(app, "随手朗读")
                .text("quick_read_reveal_orb", "显示 / 展开悬浮球")
                .separator()
                .text("quick_read_selection", "读这段文字（⌃⇧⌘1）")
                .text("quick_read_from_here", "从这里开始读（⌃⇧⌘2）")
                .text("quick_read_clipboard", "读剪贴板")
                .separator()
                .text("quick_read_open_ax_settings", "打开辅助功能设置…")
                .build()?,
        )?;
    }

    global_menu.append(
        &SubmenuBuilder::new(app, "Help")
            .text("privacy_policy", "Privacy Policy")
            .separator()
            .text("report_issue", "Report An Issue...")
            .text("readest_help", "Readest Help")
            .build()?,
    )?;

    app.on_menu_event(|app, event| {
        handle_menu_event(app, &event);
    });

    Ok(())
}

pub fn handle_menu_event(app: &AppHandle, event: &MenuEvent) {
    if quick_read::is_voice_bundle(app) {
        let mode = match event.id().as_ref() {
            "quick_read_reveal_orb" => {
                let _ = quick_read::quick_read_reveal_orb(app.clone());
                return;
            }
            "quick_read_open_ax_settings" => {
                quick_read::quick_read_open_ax_settings();
                return;
            }
            "quick_read_selection" => Some("selection"),
            "quick_read_from_here" => Some("from_here"),
            "quick_read_clipboard" => Some("clipboard"),
            _ => None,
        };
        if let Some(mode) = mode {
            let _ = quick_read::quick_read_trigger(app.clone(), mode.to_owned());
            return;
        }
    }
    let opener = app.opener();
    if event.id() == "open_file" {
        handle_open_file(app);
    } else if event.id() == "privacy_policy" {
        let _ = opener.open_url("https://readest.com/privacy-policy", None::<&str>);
    } else if event.id() == "report_issue" {
        let _ = opener.open_url("https://github.com/readest/readest/issues", None::<&str>);
    } else if event.id() == "readest_help" {
        let _ = opener.open_url("https://readest.com/support", None::<&str>);
    }
}

fn handle_open_file(app: &AppHandle) {
    use tauri_plugin_dialog::DialogExt;

    let app_handle = app.clone();

    app.dialog()
        .file()
        .add_filter(
            "Files",
            &[
                "epub", "docx", "pdf", "mobi", "azw", "azw3", "fb2", "cbz", "txt", "md",
            ],
        )
        .pick_file(move |file_path| {
            if let Some(path) = file_path {
                let payload = OpenFilesPayload {
                    files: vec![path.to_string()],
                };
                allow_file_in_scopes(&app_handle, vec![PathBuf::from(path.to_string())]);
                let _ = app_handle.emit("open-files", payload);
            }
        });
}
