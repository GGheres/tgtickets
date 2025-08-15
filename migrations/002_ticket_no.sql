ALTER TABLE registrations
    ADD COLUMN IF NOT EXISTS ticket_no INTEGER;

-- Один и тот же номер не может повторяться в рамках одного события
CREATE UNIQUE INDEX IF NOT EXISTS registrations_event_ticket_no_uq
    ON registrations(event_id, ticket_no)
    WHERE ticket_no IS NOT NULL;