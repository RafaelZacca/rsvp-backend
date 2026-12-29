-- Rewrites existing rows and deletes some of them. This cannot be undone: down.sql removes only
-- the two constraints. Hasura runs the whole file in one transaction, so if any statement fails,
-- nothing changes.

-- 1. Normalise statuses. Anything outside the four known values becomes 'pending'. The trim list is
-- every Unicode whitespace character, then the zero-width ones: U+200B to U+200D, U+2060, U+FEFF.
-- It is spelled out because [[:space:]] depends on the locale and misses the non-breaking space.
UPDATE public.rsvps SET status = lower(btrim(status,
    E'\t\n\u000B\f\r \u0085\u00A0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200A'
    '\u2028\u2029\u202F\u205F\u3000'
    '\u200B\u200C\u200D\u2060\uFEFF'));
UPDATE public.rsvps SET status = 'pending'
    WHERE status NOT IN ('pending', 'accepted', 'declined', 'maybe');

-- 2. The creator is the host, not a guest: delete RSVPs people made to their own events.
DELETE FROM public.rsvps r
    USING public.events e
    WHERE e.id = r.event_id AND e.creator_id = r.user_id;

-- 3. Merge duplicates into the row with the lowest id. It keeps the one answer the rows agree on,
-- ignoring 'pending'. If they contradict each other it becomes 'pending', because the table has
-- no timestamps to tell which answer came last.
UPDATE public.rsvps r SET status = d.status
    FROM (
        SELECT
            (array_agg(id ORDER BY id))[1] AS keep_id,
            CASE count(DISTINCT status) FILTER (WHERE status <> 'pending')
                WHEN 1 THEN max(status) FILTER (WHERE status <> 'pending')
                ELSE 'pending'
            END AS status
        FROM public.rsvps
        GROUP BY event_id, user_id
        HAVING count(*) > 1
    ) d
    WHERE r.id = d.keep_id;
DELETE FROM public.rsvps r
    USING public.rsvps k
    WHERE k.event_id = r.event_id AND k.user_id = r.user_id AND k.id < r.id;

-- 4. Keep it that way.
ALTER TABLE public.rsvps
    ADD CONSTRAINT rsvps_status_check CHECK (status IN ('pending', 'accepted', 'declined', 'maybe'));
ALTER TABLE public.rsvps
    ADD CONSTRAINT rsvps_event_id_user_id_key UNIQUE (event_id, user_id);
