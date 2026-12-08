-- Assistant credentials and audit stay inside the teacher-owned workspace JSON.
-- No student-facing access is granted to teacher_workspaces.
comment on column public.teacher_workspaces.data is
  'Teacher-owned workspace JSON. Assistant assignments, PIN hashes, XP ledger authorship and assistant salary entries are validated by the student-portal Edge Function using service_role.';
