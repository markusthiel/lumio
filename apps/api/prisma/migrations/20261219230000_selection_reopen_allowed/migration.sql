-- Whether a customer may reopen a submitted selection ("Change selection").
-- false = submitting is final; only the studio can unlock it again.
ALTER TABLE "galleries" ADD COLUMN "selectionReopenAllowed" BOOLEAN NOT NULL DEFAULT true;
