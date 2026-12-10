begin;

grant delete on public.gifts to authenticated;

create policy gifts_delete_own_draft
  on public.gifts for delete to authenticated
  using (owner_id = (select auth.uid()));

-- The orders foreign key uses ON DELETE RESTRICT. It protects an ordered gift
-- even when checkout and draft deletion race in different tabs.

commit;
