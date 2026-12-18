// Navigation appends activity without advancing the research content revision.
export function shouldApplySnapshot(current,next,requestedFrom=current) {
  if(next.project.revision!==current.project.revision)return next.project.revision>current.project.revision;
  if(requestedFrom!==current)return false;
  return !current.project.id || current.project.id!==next.project.id ||
    current.activity.at(-1)?.id!==next.activity.at(-1)?.id ||
    current.selection.documentId!==next.selection.documentId ||
    current.selection.start!==next.selection.start || current.selection.end!==next.selection.end;
}
