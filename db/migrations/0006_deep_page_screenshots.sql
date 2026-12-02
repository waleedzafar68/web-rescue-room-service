-- One screenshot per deep audit page, for the report page and the PDF (docs/ARCHITECTURE.md "Deep
-- audits", the report). Our own re-encoded JPEG as a data URI (at most 480 px wide and 80 KB), never
-- the image Google returned. Null for pages audited before this migration and pages with no picture.
alter table deep_audit_pages add column screenshot text check (screenshot is null or screenshot like 'data:image/jpeg;base64,%');
alter table deep_audit_pages add column screenshot_source text check (screenshot_source in ('final', 'first_screen', 'final_may_show_loading'));
