mod ai;
mod api_client;
mod catalog;
mod commands;
mod db;
mod error;
mod export;
mod jw_window;
mod models;
mod parser;
mod rate_limiter;
mod secrets;

use tauri::Manager;

pub fn run() {
    tauri::Builder::default()
        .manage(jw_window::JwImportState::default())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_clipboard_manager::init())
        .setup(|app| {
            let data_dir = app.path().app_data_dir()?;
            app.manage(commands::AppState::new(&data_dir)?);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::get_app_status,
            commands::check_for_updates,
            commands::save_jcourse_key,
            commands::verify_jcourse_key,
            commands::delete_jcourse_key,
            commands::get_ai_config,
            commands::save_ai_config,
            commands::delete_ai_key,
            commands::test_ai_connection,
            commands::get_cache_stats,
            commands::clear_cache,
            commands::list_watchlists,
            commands::read_sync_plans,
            commands::read_star_ids,
            commands::add_star,
            commands::merge_sync_plan,
            commands::create_watchlist,
            commands::rename_watchlist,
            commands::delete_watchlist,
            commands::parse_course_codes,
            commands::parse_course_codes_from_file,
            commands::add_codes_to_watchlist,
            commands::remove_code_from_watchlist,
            commands::remove_codes_from_watchlist,
            commands::duplicate_watchlist,
            commands::save_trial_snapshot,
            commands::get_trial_snapshot,
            commands::delete_trial_snapshot,
            commands::get_lottery_audit,
            commands::save_lottery_audit,
            commands::apply_lottery_audit_to_plan,
            commands::get_rush_plan,
            commands::save_rush_plan,
            commands::get_watchlist_detail,
            commands::import_from_jcourse_list,
            commands::sync_watchlist_codes,
            commands::fetch_reviews_for_courses,
            commands::cancel_sync,
            commands::load_course_reviews_page,
            commands::get_course_detail,
            commands::search_courses,
            commands::search_teachers,
            commands::get_teacher_courses,
            commands::get_cached_ai_summary,
            commands::summarize_course_ai,
            commands::compare_courses_ai,
            commands::generate_ai_chat_pack,
            commands::export_excel,
            commands::export_csv,
            export::save_timetable,
            commands::export_markdown_file,
            commands::list_catalog_semesters,
            commands::sync_catalog_semester,
            commands::list_catalog_groups,
            commands::query_catalog_lessons,
            commands::import_catalog_group_to_watchlist,
            commands::set_watchlist_term,
            commands::get_watchlist_schedule,
            commands::toggle_star_course,
            commands::list_starred_courses,
            commands::apply_schedule_picks,
            commands::set_watchlist_pick,
            commands::open_jw_import_window,
            commands::read_jw_import_window,
            commands::close_jw_import_window,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Tauri application");
}
