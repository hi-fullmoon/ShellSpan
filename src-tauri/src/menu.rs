use log::{error, info};
use tauri::{AppHandle, Builder, Emitter, Manager};

#[cfg(target_os = "macos")]
const MENU_OPEN_SETTINGS_ID: &str = "menu.open_settings";
#[cfg(target_os = "macos")]
const MENU_CHECK_UPDATE_ID: &str = "menu.check_update";
#[cfg(target_os = "macos")]
const MENU_ABOUT_ID: &str = "menu.about";
#[cfg(target_os = "macos")]
const APP_QUIT_MENU_ID: &str = "menu.app_quit";

#[cfg(not(target_os = "macos"))]
const TRAY_SHOW_WINDOW_ID: &str = "tray.show_window";
#[cfg(not(target_os = "macos"))]
const TRAY_OPEN_SETTINGS_ID: &str = "tray.open_settings";
#[cfg(not(target_os = "macos"))]
const TRAY_CHECK_UPDATE_ID: &str = "tray.check_update";
#[cfg(not(target_os = "macos"))]
const TRAY_QUIT_ID: &str = "tray.quit";
#[cfg(not(target_os = "macos"))]
const TRAY_ABOUT_ID: &str = "tray.about";

const DEFAULT_APP_NAME: &str = "ShellSpan";
const SYSTEM_OPEN_SETTINGS_EVENT: &str = "system-open-settings";
const SYSTEM_CHECK_UPDATE_EVENT: &str = "system-check-update";
const SYSTEM_REQUEST_APP_EXIT_EVENT: &str = "system-request-app-exit";
const SYSTEM_ABOUT_EVENT: &str = "system-about";

pub(crate) fn configure_builder(builder: Builder<tauri::Wry>) -> Builder<tauri::Wry> {
    let mut builder = builder;

    #[cfg(target_os = "macos")]
    {
        builder = builder.menu(build_macos_app_menu);
    }

    builder = builder.on_menu_event(|app, event| {
        handle_menu_event(app, event.id().as_ref());
    });

    #[cfg(not(target_os = "macos"))]
    {
        builder = builder.on_window_event(|window, event| {
            if matches!(event, tauri::WindowEvent::Destroyed) {
                cleanup_agent_runtime_after_window_destroy(window.app_handle(), window.label());
            }
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                if window.label() == "main" {
                    api.prevent_close();
                    if let Err(error) = window.hide() {
                        error!("failed to hide window while keeping tray active: {error}");
                    }
                }
            }
        });
    }

    #[cfg(target_os = "macos")]
    {
        builder = builder.on_window_event(|window, event| {
            if matches!(event, tauri::WindowEvent::Destroyed) {
                cleanup_agent_runtime_after_window_destroy(window.app_handle(), window.label());
            }
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                if window.label() == "main" {
                    api.prevent_close();
                    if let Err(error) = emit_system_request_app_exit(window.app_handle()) {
                        error!("failed to handle macOS close request: {error}");
                    }
                }
            }
        });
    }

    builder
}

fn cleanup_agent_runtime_after_window_destroy(app: &AppHandle, window_label: &str) {
    if window_label != "main" {
        return;
    }
    let (Some(runtime), Some(sessions)) = (
        app.try_state::<crate::agent_runtime::AgentRuntime>(),
        app.try_state::<crate::models::SessionManager>(),
    ) else {
        return;
    };
    match runtime.prepare_for_shutdown(&sessions) {
        Ok(count) if count > 0 => {
            info!("Cancelled {count} Agent native operation(s) after the main window was destroyed")
        }
        Ok(_) => {}
        Err(error) => error!(
            "failed to clean Agent native operations after the main window was destroyed: {error}"
        ),
    }
}

fn resolve_app_display_name(product_name: Option<&str>) -> &str {
    product_name
        .map(str::trim)
        .filter(|name| !name.is_empty())
        .unwrap_or(DEFAULT_APP_NAME)
}

fn app_display_name(app: &AppHandle) -> &str {
    resolve_app_display_name(app.config().product_name.as_deref())
}

#[cfg(any(not(target_os = "macos"), test))]
fn main_window_title_override<'a>(
    configured_title: Option<&str>,
    display_name: &'a str,
) -> Option<&'a str> {
    if display_name == DEFAULT_APP_NAME {
        return None;
    }
    match configured_title.map(str::trim) {
        None | Some("") | Some(DEFAULT_APP_NAME) => Some(display_name),
        Some(_) => None,
    }
}

// Called from the single `setup` closure in lib.rs. Tauri's `Builder::setup`
// keeps only the LAST registered closure, so registering a second one here
// would silently drop the database/credential state registered in lib.rs.
#[cfg(not(target_os = "macos"))]
pub(crate) fn initialize_tray(app: &tauri::App) -> Result<(), String> {
    let display_name = app_display_name(app.handle());
    if let Some(window) = app.get_webview_window("main") {
        window.set_decorations(false).ok();
        let configured_title = app
            .config()
            .app
            .windows
            .iter()
            .find(|config| config.label == "main")
            .map(|config| config.title.as_str());
        if let Some(title) = main_window_title_override(configured_title, display_name) {
            window.set_title(title).ok();
        }
    }

    let tray_menu = build_tray_menu(app.handle())
        .map_err(|error| format!("failed to create tray menu: {error}"))?;
    let mut tray_builder = tauri::tray::TrayIconBuilder::with_id("main")
        .tooltip(display_name)
        .menu(&tray_menu)
        .on_menu_event(|app, event| {
            handle_menu_event(app, event.id.as_ref());
        })
        .on_tray_icon_event(|tray, event| {
            if let tauri::tray::TrayIconEvent::Click {
                button: tauri::tray::MouseButton::Left,
                button_state: tauri::tray::MouseButtonState::Up,
                ..
            } = event
            {
                if let Err(error) = show_main_window(tray.app_handle()) {
                    error!("failed to show main window on tray click: {error}");
                }
            }
        });

    if let Some(icon) = app.default_window_icon().cloned() {
        tray_builder = tray_builder.icon(icon);
    }

    tray_builder
        .build(app)
        .map_err(|error| format!("failed to initialize tray icon: {error}"))?;

    Ok(())
}

fn handle_menu_event(app: &AppHandle, menu_id: &str) {
    #[cfg(target_os = "macos")]
    {
        if menu_id == MENU_ABOUT_ID {
            if let Err(error) = emit_system_about(app) {
                error!("failed to handle about menu event: {error}");
            }
            return;
        }

        if menu_id == APP_QUIT_MENU_ID {
            if let Err(error) = emit_system_request_app_exit(app) {
                error!("failed to handle app-exit menu event: {error}");
            }
            return;
        }
    }

    if is_open_settings_menu_id(menu_id) {
        // Bring the main window to the front so the settings tab becomes visible.
        if let Err(error) = show_main_window(app) {
            error!("failed to show main window for open-settings event: {error}");
        }
        if let Err(error) = emit_system_open_settings(app) {
            error!("failed to handle open-settings menu event: {error}");
        }
        return;
    }

    if is_check_update_menu_id(menu_id) {
        info!("Update check initiated menu_id={menu_id}");
        // Update feedback is rendered in the main window. This is especially
        // important for tray-menu checks when the window is currently hidden.
        if let Err(error) = show_main_window(app) {
            error!("failed to show main window for check-update event: {error}");
        }
        match emit_system_check_update(app) {
            Ok(()) => info!("Update check event delivered to frontend"),
            Err(error) => error!("failed to handle check-update menu event: {error}"),
        }
    }

    #[cfg(not(target_os = "macos"))]
    {
        if menu_id == TRAY_SHOW_WINDOW_ID {
            if let Err(error) = show_main_window(app) {
                error!("failed to show main window for show-window event: {error}");
            }
            return;
        }

        if menu_id == TRAY_ABOUT_ID {
            // The About dialog is rendered in the main window. This is especially
            // important for tray-menu clicks when the window is currently hidden.
            if let Err(error) = show_main_window(app) {
                error!("failed to show main window for about event: {error}");
            }
            if let Err(error) = emit_system_about(app) {
                error!("failed to handle about menu event: {error}");
            }
            return;
        }

        if menu_id == TRAY_QUIT_ID {
            // Bring the main window to the front so the quit confirmation dialog is visible.
            if let Err(error) = show_main_window(app) {
                error!("failed to show main window for app-exit event: {error}");
            }
            if let Err(error) = emit_system_request_app_exit(app) {
                error!("failed to handle app-exit menu event: {error}");
            }
        }
    }
}

fn is_check_update_menu_id(menu_id: &str) -> bool {
    #[cfg(target_os = "macos")]
    {
        if menu_id == MENU_CHECK_UPDATE_ID {
            return true;
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        if menu_id == TRAY_CHECK_UPDATE_ID {
            return true;
        }
    }
    false
}

fn is_open_settings_menu_id(menu_id: &str) -> bool {
    #[cfg(target_os = "macos")]
    {
        if menu_id == MENU_OPEN_SETTINGS_ID {
            return true;
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        if menu_id == TRAY_OPEN_SETTINGS_ID {
            return true;
        }
    }
    false
}

fn emit_system_open_settings(app: &AppHandle) -> Result<(), String> {
    app.emit(SYSTEM_OPEN_SETTINGS_EVENT, ())
        .map_err(|error| format!("failed to emit {SYSTEM_OPEN_SETTINGS_EVENT} event: {error}"))
}

fn emit_system_check_update(app: &AppHandle) -> Result<(), String> {
    app.emit(SYSTEM_CHECK_UPDATE_EVENT, ())
        .map_err(|error| format!("failed to emit {SYSTEM_CHECK_UPDATE_EVENT} event: {error}"))
}

fn emit_system_request_app_exit(app: &AppHandle) -> Result<(), String> {
    app.emit(SYSTEM_REQUEST_APP_EXIT_EVENT, ())
        .map_err(|error| format!("failed to emit {SYSTEM_REQUEST_APP_EXIT_EVENT} event: {error}"))
}

fn emit_system_about(app: &AppHandle) -> Result<(), String> {
    app.emit(SYSTEM_ABOUT_EVENT, ())
        .map_err(|error| format!("failed to emit {SYSTEM_ABOUT_EVENT} event: {error}"))
}

#[cfg(target_os = "macos")]
fn macos_check_update_insert_position(item_count: usize) -> usize {
    item_count.min(1)
}

#[cfg(target_os = "macos")]
fn build_macos_app_menu(app: &AppHandle) -> tauri::Result<tauri::menu::Menu<tauri::Wry>> {
    use tauri::menu::{Menu, MenuItem, MenuItemKind};

    let menu = Menu::default(app)?;
    let app_submenu = menu.items()?.into_iter().find_map(|item| match item {
        MenuItemKind::Submenu(submenu) => Some(submenu),
        _ => None,
    });

    if let Some(app_submenu) = app_submenu {
        let app_submenu_items = app_submenu.items()?;
        for (index, item) in app_submenu_items.iter().enumerate() {
            let text = match item {
                MenuItemKind::MenuItem(menu_item) => menu_item.text().ok(),
                MenuItemKind::Predefined(predefined) => predefined.text().ok(),
                _ => continue,
            };
            if let Some(text) = text {
                if text.to_lowercase().contains("about") {
                    let _ = app_submenu.remove_at(index);
                    break;
                }
            }
        }

        let display_name = app_display_name(app);
        let about_item = MenuItem::with_id(
            app,
            MENU_ABOUT_ID,
            format!("About {display_name}"),
            true,
            None::<&str>,
        )?;
        let settings_item = MenuItem::with_id(
            app,
            MENU_OPEN_SETTINGS_ID,
            "Settings...",
            true,
            None::<&str>,
        )?;
        let check_update_item = MenuItem::with_id(
            app,
            MENU_CHECK_UPDATE_ID,
            "Check for Updates...",
            true,
            None::<&str>,
        )?;
        let quit_item = MenuItem::with_id(
            app,
            APP_QUIT_MENU_ID,
            format!("Quit {display_name}"),
            true,
            None::<&str>,
        )?;

        let app_submenu_items = app_submenu.items()?;
        let quit_position = app_submenu_items.len().saturating_sub(1);
        let _ = app_submenu.remove_at(quit_position)?;
        app_submenu.insert_items(&[&about_item], 0)?;
        let insert_position = macos_check_update_insert_position(app_submenu.items()?.len());
        app_submenu.insert_items(&[&settings_item], insert_position)?;
        app_submenu.insert_items(&[&check_update_item], insert_position + 1)?;
        app_submenu.insert_items(&[&quit_item], app_submenu.items()?.len())?;
    }

    Ok(menu)
}

#[cfg(not(target_os = "macos"))]
fn build_tray_menu(app: &AppHandle) -> tauri::Result<tauri::menu::Menu<tauri::Wry>> {
    use tauri::menu::{Menu, MenuItem};

    let display_name = app_display_name(app);
    let show_window_item = MenuItem::with_id(
        app,
        TRAY_SHOW_WINDOW_ID,
        format!("Show {display_name}"),
        true,
        None::<&str>,
    )?;
    let open_settings_item =
        MenuItem::with_id(app, TRAY_OPEN_SETTINGS_ID, "Settings", true, None::<&str>)?;
    let check_update_item = MenuItem::with_id(
        app,
        TRAY_CHECK_UPDATE_ID,
        "Check for Updates",
        true,
        None::<&str>,
    )?;
    let about_item = MenuItem::with_id(app, TRAY_ABOUT_ID, "About", true, None::<&str>)?;
    let quit_item = MenuItem::with_id(app, TRAY_QUIT_ID, "Quit", true, None::<&str>)?;

    Menu::with_items(
        app,
        &[
            &show_window_item,
            &open_settings_item,
            &check_update_item,
            &about_item,
            &quit_item,
        ],
    )
}

pub(crate) fn show_main_window(app: &AppHandle) -> Result<(), String> {
    let window = app
        .get_webview_window("main")
        .ok_or_else(|| "main window not found".to_string())?;
    window
        .unminimize()
        .map_err(|error| format!("failed to unminimize main window: {error}"))?;
    window
        .show()
        .map_err(|error| format!("failed to show main window: {error}"))?;
    window
        .set_focus()
        .map_err(|error| format!("failed to focus main window: {error}"))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn check_update_menu_ids_are_recognized() {
        #[cfg(target_os = "macos")]
        assert!(is_check_update_menu_id(MENU_CHECK_UPDATE_ID));
        #[cfg(not(target_os = "macos"))]
        assert!(is_check_update_menu_id(TRAY_CHECK_UPDATE_ID));
        assert!(!is_check_update_menu_id("tray.quit"));
    }

    #[test]
    fn open_settings_menu_id_is_recognized() {
        #[cfg(target_os = "macos")]
        assert!(is_open_settings_menu_id(MENU_OPEN_SETTINGS_ID));
        #[cfg(not(target_os = "macos"))]
        assert!(is_open_settings_menu_id(TRAY_OPEN_SETTINGS_ID));
        assert!(!is_open_settings_menu_id("menu.check_update"));
    }

    #[test]
    fn app_display_name_uses_product_name_or_falls_back_to_default() {
        assert_eq!(
            resolve_app_display_name(Some("ShellSpan Dev")),
            "ShellSpan Dev"
        );
        assert_eq!(resolve_app_display_name(Some("  ")), DEFAULT_APP_NAME);
        assert_eq!(resolve_app_display_name(None), DEFAULT_APP_NAME);
    }

    #[test]
    fn main_window_title_override_applies_only_to_default_title() {
        assert_eq!(
            main_window_title_override(Some("ShellSpan"), "ShellSpan Dev"),
            Some("ShellSpan Dev")
        );
        assert_eq!(
            main_window_title_override(Some(""), "ShellSpan Dev"),
            Some("ShellSpan Dev")
        );
        assert_eq!(
            main_window_title_override(None, "ShellSpan Dev"),
            Some("ShellSpan Dev")
        );
        assert_eq!(
            main_window_title_override(Some("ShellSpan"), "ShellSpan"),
            None
        );
        assert_eq!(
            main_window_title_override(Some("ShellSpan native validation"), "ShellSpan Dev"),
            None
        );
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_check_update_item_is_inserted_directly_after_about() {
        assert_eq!(macos_check_update_insert_position(0), 0);
        assert_eq!(macos_check_update_insert_position(1), 1);
        assert_eq!(macos_check_update_insert_position(4), 1);
    }
}
