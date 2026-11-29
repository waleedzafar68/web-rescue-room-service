-- 0002 seeded the Free group's description with a stale Opus figure ($1.62; one Opus run now
-- reserves $2.08). Drop the figure, so it cannot drift again, unless an admin already rewrote it.
update groups
set description = 'Everyone who signs up. Claude Opus is off: one Opus run reserves more than the $1.00 day.'
where name = 'Free'
  and description = 'Everyone who signs up. Claude Opus is off: one Opus run reserves $1.62, more than the $1.00 day.';
