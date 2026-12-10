// Whose promises /promises lists for a viewer, in one place: the page's own read and every link to it
// decide with this, so a link never leads to a list that would not hold the promise (R-DAY-10).
//
// Owner, Admin and Team Lead read `scope=visible` (every promise the tasks policy shows them, which is
// also what a person's page shows them); every other role reads `scope=mine`, their own only.
const TEAM_ROLES = new Set(['owner', 'admin', 'team_lead']);

/** True for the roles whose Promises page lists the promises they can see, not only their own. */
export function seesTeamPromises(role: string | null | undefined): boolean {
  return TEAM_ROLES.has(role ?? '');
}

/** True when this promise is on the viewer's Promises page (while it is open): their own, or any they see for a team role. */
export function listedOnPromises(task: { assigneeUserId: string }, viewer: { userId: string | null | undefined; role: string | null | undefined }): boolean {
  return seesTeamPromises(viewer.role) || (viewer.userId != null && task.assigneeUserId === viewer.userId);
}
