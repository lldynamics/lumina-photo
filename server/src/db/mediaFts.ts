// Shared by schema rebuilds and incremental updates. The caller may append a WHERE clause.
export const insertMediaFtsSql = `
INSERT INTO media_fts (
  rowid, media_id, filename, folder_path, camera_model, lens_model, location_name, notes, tags_text
)
SELECT
  m.id, m.id,
  COALESCE(m.filename, ''),
  COALESCE(m.folder_path, ''),
  COALESCE(m.camera_model, ''),
  COALESCE(m.lens_model, ''),
  COALESCE(m.location_name, ''),
  COALESCE(m.notes, ''),
  TRIM(
    COALESCE(
      (
        SELECT GROUP_CONCAT(t.path, ' ')
        FROM media_tags mt
        JOIN tags t ON t.id = mt.tag_id
        WHERE mt.media_id = m.id
      ),
      ''
    ) || ' ' ||
    COALESCE(
      REPLACE(
        (
          SELECT GROUP_CONCAT(DISTINCT p.name)
          FROM media_faces mf
          JOIN people p ON p.id = mf.person_id
          WHERE mf.media_id = m.id AND p.name IS NOT NULL AND TRIM(p.name) != ''
        ),
        ',',
        ' '
      ),
      ''
    ) || ' ' ||
    COALESCE(
      (SELECT ocr_text FROM media_ai_state ai WHERE ai.media_id = m.id),
      ''
    )
  )
FROM media m
`;
