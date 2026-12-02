-- Let an overlap read skip events that ended before the visible calendar range.
create index calendar_events_owner_end_idx on public.calendar_events (owner_id, ends_at);
