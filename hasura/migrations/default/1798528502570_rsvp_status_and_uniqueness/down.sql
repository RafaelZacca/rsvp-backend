-- Irreversible for data: this removes the two constraints only. RSVPs the up migration deleted or
-- merged are not restored, and neither is the original text of the statuses it changed.
ALTER TABLE public.rsvps DROP CONSTRAINT rsvps_event_id_user_id_key;
ALTER TABLE public.rsvps DROP CONSTRAINT rsvps_status_check;
