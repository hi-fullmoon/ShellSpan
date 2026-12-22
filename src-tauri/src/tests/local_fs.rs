    use super::*;
    use tempfile::TempDir;

    fn make_request(
        sources: Vec<&str>,
        destination: &str,
        policies: Vec<UploadConflictPolicy>,
    ) -> CopyLocalPathsRequest {
        CopyLocalPathsRequest {
            source_paths: sources.into_iter().map(|s| s.to_string()).collect(),
            destination_directory: destination.to_string(),
            conflict_policies: policies,
            operation_id: "test-op".to_string(),
        }
    }

    #[test]
    fn previews_a_local_utf8_file() {
        let temp = TempDir::new().unwrap();
        let source = temp.path().join("notes.txt");
        fs::write(&source, "hello\nworld").unwrap();

        let response = read_local_file_blocking(source.to_string_lossy().to_string()).unwrap();

        assert_eq!(response.name, "notes.txt");
        assert_eq!(response.content, "hello\nworld");
        assert_eq!(response.content_encoding, "utf8");
        assert!(response.is_text);
        assert!(!response.truncated);
    }

    #[test]
    fn previews_local_binary_data_as_base64() {
        let temp = TempDir::new().unwrap();
        let source = temp.path().join("image.png");
        fs::write(&source, [0_u8, 1, 2]).unwrap();

        let response = read_local_file_blocking(source.to_string_lossy().to_string()).unwrap();

        assert_eq!(response.content, "AAEC");
        assert_eq!(response.content_encoding, "base64");
        assert!(!response.is_text);
        assert!(!response.truncated);
    }

    #[test]
    fn returns_metadata_without_loading_an_oversized_complete_file() {
        let temp = TempDir::new().unwrap();
        let source = temp.path().join("large.mp4");
        let file = fs::File::create(&source).unwrap();
        file.set_len(PREVIEW_COMPLETE_FILE_SIZE_LIMIT + 1).unwrap();

        let response = read_local_file_blocking(source.to_string_lossy().to_string()).unwrap();

        assert_eq!(response.content_encoding, "none");
        assert!(response.content.is_empty());
        assert!(response.truncated);
        assert_eq!(response.size, PREVIEW_COMPLETE_FILE_SIZE_LIMIT + 1);
    }

    #[test]
    fn keeps_a_bounded_prefix_for_large_local_text_files() {
        let temp = TempDir::new().unwrap();
        let source = temp.path().join("large.log");
        fs::write(
            &source,
            vec![b'a'; (PREVIEW_TEXT_PREFIX_SIZE_LIMIT + 32) as usize],
        )
        .unwrap();

        let response = read_local_file_blocking(source.to_string_lossy().to_string()).unwrap();

        assert_eq!(response.content_encoding, "utf8");
        assert_eq!(
            response.content.len(),
            PREVIEW_TEXT_PREFIX_SIZE_LIMIT as usize
        );
        assert!(response.truncated);
    }

    #[test]
    fn rejects_local_directories_for_preview() {
        let temp = TempDir::new().unwrap();

        let result = read_local_file_blocking(temp.path().to_string_lossy().to_string());

        assert_eq!(result.unwrap_err(), "cannot preview a directory");
    }

    #[test]
    fn copies_a_single_file_into_destination() {
        let temp = TempDir::new().unwrap();
        let src = temp.path().join("file.txt");
        let dest_dir = temp.path().join("dest");
        fs::write(&src, "hello").unwrap();

        let request = make_request(
            vec![src.to_str().unwrap()],
            dest_dir.to_str().unwrap(),
            vec![],
        );
        copy_local_paths_blocking(request).unwrap();

        let copied = dest_dir.join("file.txt");
        assert!(copied.exists());
        assert_eq!(fs::read_to_string(copied).unwrap(), "hello");
    }

    #[test]
    fn copies_a_nested_directory_recursively() {
        let temp = TempDir::new().unwrap();
        let src_dir = temp.path().join("src");
        let nested = src_dir.join("nested");
        fs::create_dir_all(&nested).unwrap();
        fs::write(nested.join("inner.txt"), "inner").unwrap();
        let dest_dir = temp.path().join("dest");

        let request = make_request(
            vec![src_dir.to_str().unwrap()],
            dest_dir.to_str().unwrap(),
            vec![],
        );
        copy_local_paths_blocking(request).unwrap();

        assert!(dest_dir.join("src").exists());
        assert!(dest_dir.join("src/nested/inner.txt").exists());
    }

    #[test]
    fn overwrite_replaces_existing_file() {
        let temp = TempDir::new().unwrap();
        let src = temp.path().join("file.txt");
        let dest_dir = temp.path().join("dest");
        fs::create_dir_all(&dest_dir).unwrap();
        fs::write(&src, "new").unwrap();
        fs::write(dest_dir.join("file.txt"), "old").unwrap();

        let request = make_request(
            vec![src.to_str().unwrap()],
            dest_dir.to_str().unwrap(),
            vec![UploadConflictPolicy::Overwrite],
        );
        copy_local_paths_blocking(request).unwrap();

        assert_eq!(
            fs::read_to_string(dest_dir.join("file.txt")).unwrap(),
            "new"
        );
    }

    #[test]
    fn skip_leaves_existing_file_unchanged() {
        let temp = TempDir::new().unwrap();
        let src = temp.path().join("file.txt");
        let dest_dir = temp.path().join("dest");
        fs::create_dir_all(&dest_dir).unwrap();
        fs::write(&src, "new").unwrap();
        fs::write(dest_dir.join("file.txt"), "old").unwrap();

        let request = make_request(
            vec![src.to_str().unwrap()],
            dest_dir.to_str().unwrap(),
            vec![UploadConflictPolicy::Skip],
        );
        copy_local_paths_blocking(request).unwrap();

        assert_eq!(
            fs::read_to_string(dest_dir.join("file.txt")).unwrap(),
            "old"
        );
    }

    #[test]
    fn fail_errors_on_existing_file() {
        let temp = TempDir::new().unwrap();
        let src = temp.path().join("file.txt");
        let dest_dir = temp.path().join("dest");
        fs::create_dir_all(&dest_dir).unwrap();
        fs::write(&src, "new").unwrap();
        fs::write(dest_dir.join("file.txt"), "old").unwrap();

        let request = make_request(
            vec![src.to_str().unwrap()],
            dest_dir.to_str().unwrap(),
            vec![UploadConflictPolicy::Fail],
        );
        let result = copy_local_paths_blocking(request);
        assert!(result.is_err());
        assert!(result.unwrap_err().contains("file.txt"));
    }

    #[test]
    fn replace_replaces_existing_directory_contents() {
        let temp = TempDir::new().unwrap();
        let src_dir = temp.path().join("src");
        let src_nested = src_dir.join("nested");
        fs::create_dir_all(&src_nested).unwrap();
        fs::write(src_nested.join("new.txt"), "new").unwrap();

        let dest_dir = temp.path().join("dest");
        let dest_existing = dest_dir.join("src");
        let dest_existing_nested = dest_existing.join("nested");
        fs::create_dir_all(&dest_existing_nested).unwrap();
        fs::write(dest_existing_nested.join("old.txt"), "old").unwrap();

        let request = make_request(
            vec![src_dir.to_str().unwrap()],
            dest_dir.to_str().unwrap(),
            vec![UploadConflictPolicy::Replace],
        );
        copy_local_paths_blocking(request).unwrap();

        assert!(dest_existing.join("nested/new.txt").exists());
        assert!(!dest_existing_nested.join("old.txt").exists());
    }

    #[test]
    fn overwrite_file_onto_itself_is_a_noop() {
        let temp = TempDir::new().unwrap();
        let source = temp.path().join("file.txt");
        fs::write(&source, "unchanged").unwrap();

        let request = make_request(
            vec![source.to_str().unwrap()],
            temp.path().to_str().unwrap(),
            vec![UploadConflictPolicy::Overwrite],
        );
        copy_local_paths_blocking(request).unwrap();

        assert_eq!(fs::read_to_string(source).unwrap(), "unchanged");
    }

    #[test]
    fn replace_directory_onto_itself_is_a_noop() {
        let temp = TempDir::new().unwrap();
        let source = temp.path().join("source");
        fs::create_dir(&source).unwrap();
        fs::write(source.join("keep.txt"), "unchanged").unwrap();

        let request = make_request(
            vec![source.to_str().unwrap()],
            temp.path().to_str().unwrap(),
            vec![UploadConflictPolicy::Replace],
        );
        copy_local_paths_blocking(request).unwrap();

        assert_eq!(
            fs::read_to_string(source.join("keep.txt")).unwrap(),
            "unchanged"
        );
    }

    #[test]
    fn copy_rejects_directory_into_its_descendant() {
        let temp = TempDir::new().unwrap();
        let source = temp.path().join("source");
        let nested_destination = source.join("nested");
        fs::create_dir_all(&nested_destination).unwrap();
        fs::write(source.join("keep.txt"), "unchanged").unwrap();

        let request = make_request(
            vec![source.to_str().unwrap()],
            nested_destination.to_str().unwrap(),
            vec![],
        );
        let result = copy_local_paths_blocking(request);

        assert!(result.is_err());
        assert_eq!(
            fs::read_to_string(source.join("keep.txt")).unwrap(),
            "unchanged"
        );
    }

    #[test]
    fn renames_a_file_within_the_same_directory() {
        let temp = TempDir::new().unwrap();
        let src = temp.path().join("old.txt");
        fs::write(&src, "hello").unwrap();

        rename_local_path_blocking(src.to_str().unwrap().to_string(), "new.txt".to_string())
            .unwrap();

        assert!(!src.exists());
        assert_eq!(
            fs::read_to_string(temp.path().join("new.txt")).unwrap(),
            "hello"
        );
    }

    #[test]
    fn rename_fails_when_target_name_exists() {
        let temp = TempDir::new().unwrap();
        fs::write(temp.path().join("old.txt"), "a").unwrap();
        fs::write(temp.path().join("new.txt"), "b").unwrap();

        let result = rename_local_path_blocking(
            temp.path().join("old.txt").to_str().unwrap().to_string(),
            "new.txt".to_string(),
        );
        assert!(result.is_err());
        assert_eq!(
            fs::read_to_string(temp.path().join("old.txt")).unwrap(),
            "a"
        );
    }

    #[test]
    fn rename_rejects_empty_and_separator_names() {
        let temp = TempDir::new().unwrap();
        let src = temp.path().join("old.txt");
        fs::write(&src, "a").unwrap();

        assert!(
            rename_local_path_blocking(src.to_str().unwrap().to_string(), "  ".to_string())
                .is_err()
        );
        assert!(
            rename_local_path_blocking(src.to_str().unwrap().to_string(), "a/b".to_string())
                .is_err()
        );
        assert!(
            rename_local_path_blocking(src.to_str().unwrap().to_string(), "a\\b".to_string())
                .is_err()
        );
        assert!(src.exists());
    }

    #[test]
    fn paste_copies_file_without_conflict() {
        let temp = TempDir::new().unwrap();
        let src_dir = temp.path().join("src");
        fs::create_dir(&src_dir).unwrap();
        let src = src_dir.join("report.txt");
        fs::write(&src, "data").unwrap();
        let dest = temp.path().join("dest");
        fs::create_dir(&dest).unwrap();

        let written = paste_local_paths_blocking(
            vec![src.to_str().unwrap().to_string()],
            dest.to_str().unwrap().to_string(),
            "copy".to_string(),
        )
        .unwrap();

        assert_eq!(written.len(), 1);
        assert_eq!(fs::read_to_string(dest.join("report.txt")).unwrap(), "data");
    }

    #[test]
    fn paste_auto_renames_on_conflict() {
        let temp = TempDir::new().unwrap();
        let src = temp.path().join("report.txt");
        fs::write(&src, "new").unwrap();

        let written = paste_local_paths_blocking(
            vec![src.to_str().unwrap().to_string()],
            temp.path().to_str().unwrap().to_string(),
            "copy".to_string(),
        )
        .unwrap();

        assert_eq!(
            written,
            vec![portable_local_path(&temp.path().join("report copy.txt"))]
        );
        assert_eq!(
            fs::read_to_string(temp.path().join("report copy.txt")).unwrap(),
            "new"
        );
    }

    #[test]
    fn paste_increments_suffix_for_repeated_conflicts() {
        let temp = TempDir::new().unwrap();
        fs::write(temp.path().join("report.txt"), "0").unwrap();
        fs::write(temp.path().join("report copy.txt"), "1").unwrap();
        let src_dir = temp.path().join("src");
        fs::create_dir(&src_dir).unwrap();
        let src = src_dir.join("report.txt");
        fs::write(&src, "new").unwrap();

        let written = paste_local_paths_blocking(
            vec![src.to_str().unwrap().to_string()],
            temp.path().to_str().unwrap().to_string(),
            "copy".to_string(),
        )
        .unwrap();

        assert!(written[0].ends_with("report copy 2.txt"));
    }

    #[test]
    fn paste_auto_renames_directories_and_extensionless_files() {
        let temp = TempDir::new().unwrap();
        let src_dir = temp.path().join("src");
        fs::create_dir(&src_dir).unwrap();
        fs::create_dir(src_dir.join("docs")).unwrap();
        fs::write(src_dir.join("docs/a.txt"), "a").unwrap();
        fs::write(src_dir.join("Makefile"), "m").unwrap();
        let dest = temp.path().join("dest");
        fs::create_dir(&dest).unwrap();
        fs::create_dir(dest.join("docs")).unwrap();
        fs::write(dest.join("Makefile"), "old").unwrap();

        let written = paste_local_paths_blocking(
            vec![
                src_dir.join("docs").to_str().unwrap().to_string(),
                src_dir.join("Makefile").to_str().unwrap().to_string(),
            ],
            dest.to_str().unwrap().to_string(),
            "copy".to_string(),
        )
        .unwrap();

        assert!(dest.join("docs copy/a.txt").exists());
        assert_eq!(fs::read_to_string(dest.join("Makefile copy")).unwrap(), "m");
        assert_eq!(written.len(), 2);
    }

    #[test]
    fn paste_rejects_directory_into_its_descendant() {
        let temp = TempDir::new().unwrap();
        let source = temp.path().join("source");
        let nested_destination = source.join("nested");
        fs::create_dir_all(&nested_destination).unwrap();
        fs::write(source.join("keep.txt"), "unchanged").unwrap();

        let result = paste_local_paths_blocking(
            vec![source.to_str().unwrap().to_string()],
            nested_destination.to_str().unwrap().to_string(),
            "copy".to_string(),
        );

        assert!(result.is_err());
        assert_eq!(
            fs::read_to_string(source.join("keep.txt")).unwrap(),
            "unchanged"
        );
    }

    #[test]
    fn paste_uses_localized_suffix() {
        let temp = TempDir::new().unwrap();
        let src = temp.path().join("报告.txt");
        fs::write(&src, "data").unwrap();

        let written = paste_local_paths_blocking(
            vec![src.to_str().unwrap().to_string()],
            temp.path().to_str().unwrap().to_string(),
            "副本".to_string(),
        )
        .unwrap();

        assert!(written[0].ends_with("报告 副本.txt"));
    }

    #[test]
    fn trash_rejects_empty_path_list() {
        let result = trash_local_paths_blocking(vec![]);
        assert!(result.is_err());
    }

    #[test]
    fn trash_fails_for_missing_path() {
        let temp = TempDir::new().unwrap();
        let missing = temp.path().join("does-not-exist.txt");
        let result = trash_local_paths_blocking(vec![missing.to_str().unwrap().to_string()]);
        assert!(result.is_err());
    }

    #[test]
    fn replace_preserves_existing_directory_when_source_copy_fails() {
        let temp = TempDir::new().unwrap();
        let missing_src = temp.path().join("src");
        let dest_dir = temp.path().join("dest");
        let existing_dir = dest_dir.join("src");
        fs::create_dir_all(&existing_dir).unwrap();
        fs::write(existing_dir.join("important.txt"), "keep-me").unwrap();

        let request = make_request(
            vec![missing_src.to_str().unwrap()],
            dest_dir.to_str().unwrap(),
            vec![UploadConflictPolicy::Replace],
        );
        let result = copy_local_paths_blocking(request);

        assert!(result.is_err());
        assert_eq!(
            fs::read_to_string(existing_dir.join("important.txt")).unwrap(),
            "keep-me"
        );
    }

    #[test]
    fn replace_handles_file_replacing_directory_and_directory_replacing_file() {
        let temp = TempDir::new().unwrap();
        let src_root = temp.path().join("src_root");
        fs::create_dir_all(&src_root).unwrap();
        let dest_dir = temp.path().join("dest");
        fs::create_dir_all(&dest_dir).unwrap();

        let src_file = src_root.join("entry");
        fs::write(&src_file, "file-data").unwrap();
        fs::create_dir_all(dest_dir.join("entry")).unwrap();
        fs::write(dest_dir.join("entry/old.txt"), "old").unwrap();

        copy_local_paths_blocking(make_request(
            vec![src_file.to_str().unwrap()],
            dest_dir.to_str().unwrap(),
            vec![UploadConflictPolicy::Replace],
        ))
        .unwrap();
        assert!(dest_dir.join("entry").is_file());
        assert_eq!(
            fs::read_to_string(dest_dir.join("entry")).unwrap(),
            "file-data"
        );

        let src_dir_root = temp.path().join("src_dir_root");
        let src_dir = src_dir_root.join("entry");
        fs::create_dir_all(&src_dir).unwrap();
        fs::write(src_dir.join("nested.txt"), "dir-data").unwrap();

        copy_local_paths_blocking(make_request(
            vec![src_dir.to_str().unwrap()],
            dest_dir.to_str().unwrap(),
            vec![UploadConflictPolicy::Replace],
        ))
        .unwrap();
        assert!(dest_dir.join("entry").is_dir());
        assert_eq!(
            fs::read_to_string(dest_dir.join("entry/nested.txt")).unwrap(),
            "dir-data"
        );
    }

    #[test]
    fn rename_rejects_dot_names_and_supports_broken_symlinks() {
        let temp = TempDir::new().unwrap();
        let file = temp.path().join("hello.txt");
        fs::write(&file, "hi").unwrap();
        assert!(
            rename_local_path_blocking(file.to_string_lossy().to_string(), ".".to_string())
                .is_err()
        );
        assert!(
            rename_local_path_blocking(file.to_string_lossy().to_string(), "..".to_string())
                .is_err()
        );

        #[cfg(unix)]
        {
            let broken = temp.path().join("broken-link");
            std::os::unix::fs::symlink(temp.path().join("does-not-exist"), &broken).unwrap();
            rename_local_path_blocking(
                broken.to_string_lossy().to_string(),
                "renamed-link".to_string(),
            )
            .unwrap();
            assert!(fs::symlink_metadata(temp.path().join("renamed-link")).is_ok());
            assert!(fs::symlink_metadata(&broken).is_err());
        }
    }

    #[cfg(any(target_os = "macos", target_os = "windows"))]
    #[test]
    fn rename_allows_case_only_change_and_paste_avoids_case_collision() {
        let temp = TempDir::new().unwrap();
        let original = temp.path().join("readme.txt");
        fs::write(&original, "content").unwrap();

        rename_local_path_blocking(
            original.to_string_lossy().to_string(),
            "README.txt".to_string(),
        )
        .unwrap();
        let names: Vec<String> = fs::read_dir(temp.path())
            .unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().to_string())
            .collect();
        assert!(names.contains(&"README.txt".to_string()));

        let src_dir = temp.path().join("src");
        fs::create_dir(&src_dir).unwrap();
        let src_file = src_dir.join("readme.txt");
        fs::write(&src_file, "new-copy").unwrap();

        let written = paste_local_paths_blocking(
            vec![src_file.to_string_lossy().to_string()],
            temp.path().to_string_lossy().to_string(),
            "copy".to_string(),
        )
        .unwrap();
        assert!(written[0].ends_with("readme copy.txt"));
        assert_eq!(
            fs::read_to_string(temp.path().join("README.txt")).unwrap(),
            "content"
        );

        let fail_copy = copy_local_paths_blocking(make_request(
            vec![src_file.to_str().unwrap()],
            temp.path().to_str().unwrap(),
            vec![UploadConflictPolicy::Fail],
        ));
        assert!(fail_copy.is_err());
        assert_eq!(
            fs::read_to_string(temp.path().join("README.txt")).unwrap(),
            "content"
        );

        #[cfg(target_os = "macos")]
        {
            let broken = temp.path().join("broken.lnk");
            std::os::unix::fs::symlink(temp.path().join("missing-target"), &broken).unwrap();
            rename_local_path_blocking(
                broken.to_string_lossy().to_string(),
                "BROKEN.lnk".to_string(),
            )
            .unwrap();
            let updated_names: Vec<String> = fs::read_dir(temp.path())
                .unwrap()
                .map(|entry| entry.unwrap().file_name().to_string_lossy().to_string())
                .collect();
            assert!(updated_names.contains(&"BROKEN.lnk".to_string()));
        }
    }

    #[cfg(unix)]
    #[test]
    fn unix_backslash_in_filename_does_not_traverse_directories() {
        let temp = TempDir::new().unwrap();
        let nested = temp.path().join("nested");
        fs::create_dir(&nested).unwrap();
        let outside = temp.path().join("victim.txt");
        fs::write(&outside, "keep-me").unwrap();
        let weird = nested.join(r"..\victim.txt");
        fs::write(&weird, "weird-file").unwrap();

        rename_local_path_blocking(
            weird.to_string_lossy().to_string(),
            "renamed.txt".to_string(),
        )
        .unwrap();

        assert_eq!(fs::read_to_string(&outside).unwrap(), "keep-me");
        assert_eq!(
            fs::read_to_string(nested.join("renamed.txt")).unwrap(),
            "weird-file"
        );
    }

    #[cfg(unix)]
    #[test]
    fn copy_overwrite_refuses_to_follow_destination_symlink() {
        let temp = TempDir::new().unwrap();
        let src_dir = temp.path().join("src");
        let dst_dir = temp.path().join("dst");
        fs::create_dir(&src_dir).unwrap();
        fs::create_dir(&dst_dir).unwrap();

        let outside = temp.path().join("outside.txt");
        fs::write(&outside, "original-outside").unwrap();
        let source = src_dir.join("target.txt");
        fs::write(&source, "attacker-content").unwrap();
        std::os::unix::fs::symlink(&outside, dst_dir.join("target.txt")).unwrap();

        let result = copy_local_paths_blocking(make_request(
            vec![source.to_str().unwrap()],
            dst_dir.to_str().unwrap(),
            vec![UploadConflictPolicy::Overwrite],
        ));

        assert!(result.is_err());
        assert_eq!(fs::read_to_string(&outside).unwrap(), "original-outside");
    }

    #[test]
    fn creates_local_file_and_directory_and_rejects_invalid_names() {
        let temp = TempDir::new().unwrap();
        let dir = temp.path().to_string_lossy().to_string();

        let created_file = create_local_entry_blocking(
            dir.clone(),
            "notes.md".to_string(),
            CreateRemoteEntryKind::File,
        )
        .unwrap();
        assert!(Path::new(&created_file).is_file());

        let created_dir = create_local_entry_blocking(
            dir.clone(),
            "assets".to_string(),
            CreateRemoteEntryKind::Directory,
        )
        .unwrap();
        assert!(Path::new(&created_dir).is_dir());

        assert!(create_local_entry_blocking(
            dir.clone(),
            "notes.md".to_string(),
            CreateRemoteEntryKind::File
        )
        .is_err());
        for invalid in ["", "  ", ".", "..", "a/b", "a\\b"] {
            assert!(create_local_entry_blocking(
                dir.clone(),
                invalid.to_string(),
                CreateRemoteEntryKind::File
            )
            .is_err());
        }
        assert!(create_local_entry_blocking(
            temp.path().join("missing").to_string_lossy().to_string(),
            "ok.txt".to_string(),
            CreateRemoteEntryKind::File
        )
        .is_err());
    }

    #[test]
    fn read_and_write_local_file_preserves_bom_crlf_and_detects_conflicts() {
        let temp = TempDir::new().unwrap();
        let file = temp.path().join("config.ini");
        let initial_bytes = b"\xef\xbb\xbfa=1\r\nb=2\r\n";
        fs::write(&file, initial_bytes).unwrap();

        let path_str = file.to_string_lossy().to_string();
        let read = read_local_file_for_edit_blocking(path_str.clone()).unwrap();
        assert!(read.editable);
        assert!(!read.large_file_mode);
        assert!(read.has_bom);
        assert_eq!(read.line_ending, TextLineEnding::Crlf);
        assert_eq!(read.content, "a=1\nb=2\n");
        let original_hash = read.sha256.clone().unwrap();

        // Simulate external modification before save.
        fs::write(&file, b"\xef\xbb\xbfa=external\r\nb=2\r\n").unwrap();
        let conflict = write_local_file_blocking(WriteLocalFileRequest {
            path: path_str.clone(),
            content: "a=mine\nb=2\n".to_string(),
            expected_sha256: Some(original_hash.clone()),
            force: false,
            line_ending: read.line_ending,
            has_bom: read.has_bom,
        })
        .unwrap();
        assert_eq!(conflict.status, "conflict");
        assert_ne!(conflict.sha256, original_hash);
        assert_eq!(
            fs::read(&file).unwrap(),
            b"\xef\xbb\xbfa=external\r\nb=2\r\n"
        );

        // Saving with the current hash succeeds and preserves BOM + CRLF.
        let saved = write_local_file_blocking(WriteLocalFileRequest {
            path: path_str.clone(),
            content: "a=mine\nb=3\n".to_string(),
            expected_sha256: Some(conflict.sha256),
            force: false,
            line_ending: TextLineEnding::Crlf,
            has_bom: true,
        })
        .unwrap();
        assert_eq!(saved.status, "saved");
        assert_eq!(fs::read(&file).unwrap(), b"\xef\xbb\xbfa=mine\r\nb=3\r\n");

        let stat = stat_local_file_blocking(path_str, true).unwrap();
        assert!(stat.exists);
        assert_eq!(stat.sha256.as_deref(), Some(saved.sha256.as_str()));
    }

    #[test]
    fn read_local_file_for_edit_enforces_large_file_and_encoding_tiers() {
        let temp = TempDir::new().unwrap();

        // Long single line (> 10,000 chars) enables large_file_mode while staying editable.
        let minified = temp.path().join("bundle.min.js");
        fs::write(&minified, "a".repeat(EDIT_LONG_LINE_CHAR_THRESHOLD + 50)).unwrap();
        let minified_res =
            read_local_file_for_edit_blocking(minified.to_string_lossy().to_string()).unwrap();
        assert!(minified_res.editable);
        assert!(minified_res.large_file_mode);
        assert_eq!(minified_res.read_only_reason, None);

        // File between 2 MiB and 10 MiB enables large_file_mode while staying editable.
        let medium = temp.path().join("medium.log");
        let line = "0123456789abcdef\n";
        let repeats = (EDIT_FULL_FEATURE_SIZE_LIMIT as usize / line.len()) + 100;
        fs::write(&medium, line.repeat(repeats)).unwrap();
        let medium_res =
            read_local_file_for_edit_blocking(medium.to_string_lossy().to_string()).unwrap();
        assert!(medium_res.editable);
        assert!(medium_res.large_file_mode);
        assert!(!medium_res.truncated);

        // File > 10 MiB falls back to read-only truncated preview.
        let huge = temp.path().join("huge.log");
        let huge_repeats = (EDIT_LOCAL_FILE_SIZE_LIMIT as usize / line.len()) + 200;
        fs::write(&huge, line.repeat(huge_repeats)).unwrap();
        let huge_res =
            read_local_file_for_edit_blocking(huge.to_string_lossy().to_string()).unwrap();
        assert!(!huge_res.editable);
        assert!(huge_res.truncated);
        assert_eq!(
            huge_res.read_only_reason,
            Some(FileEditReadOnlyReason::TooLarge)
        );

        // UTF-16 file is non-UTF-8 and stays read-only.
        let utf16 = temp.path().join("utf16.txt");
        fs::write(&utf16, [0xff, 0xfe, b'h', 0x00, b'i', 0x00]).unwrap();
        let utf16_res =
            read_local_file_for_edit_blocking(utf16.to_string_lossy().to_string()).unwrap();
        assert!(!utf16_res.editable);
        assert_eq!(
            utf16_res.read_only_reason,
            Some(FileEditReadOnlyReason::NonUtf8)
        );

        // Binary file with NUL bytes stays read-only.
        let bin = temp.path().join("data.bin");
        fs::write(&bin, [0x00, 0x01, 0x02, 0x03]).unwrap();
        let bin_res = read_local_file_for_edit_blocking(bin.to_string_lossy().to_string()).unwrap();
        assert!(!bin_res.editable);
        assert_eq!(
            bin_res.read_only_reason,
            Some(FileEditReadOnlyReason::Binary)
        );
    }

    #[cfg(unix)]
    #[test]
    fn write_local_file_follows_symlink_and_preserves_permissions() {
        use std::os::unix::fs::PermissionsExt;

        let temp = TempDir::new().unwrap();
        let real_file = temp.path().join("script.sh");
        let link_file = temp.path().join("script-link.sh");
        fs::write(&real_file, "#!/bin/sh\necho old\n").unwrap();
        fs::set_permissions(&real_file, fs::Permissions::from_mode(0o755)).unwrap();
        std::os::unix::fs::symlink(&real_file, &link_file).unwrap();

        let saved = write_local_file_blocking(WriteLocalFileRequest {
            path: link_file.to_string_lossy().to_string(),
            content: "#!/bin/sh\necho new\n".to_string(),
            expected_sha256: None,
            force: true,
            line_ending: TextLineEnding::Lf,
            has_bom: false,
        })
        .unwrap();
        assert_eq!(saved.status, "saved");
        assert!(fs::symlink_metadata(&link_file)
            .unwrap()
            .file_type()
            .is_symlink());
        assert_eq!(
            fs::read_to_string(&real_file).unwrap(),
            "#!/bin/sh\necho new\n"
        );
        let mode = fs::metadata(&real_file).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o755);
    }
