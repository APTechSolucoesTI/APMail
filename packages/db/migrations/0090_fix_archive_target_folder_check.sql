ALTER TABLE mail_archive_imports
  DROP CONSTRAINT mail_archive_imports_target_folder_check,
  ADD CONSTRAINT mail_archive_imports_target_folder_check
    CHECK (
      target_folder IS NULL OR (
        length(target_folder) BETWEEN 1 AND 100
        AND strpos(target_folder, '/') = 0
        AND strpos(target_folder, chr(92)) = 0
      )
    );
