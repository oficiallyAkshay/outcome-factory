// The Linear queries a pull and a status write send. A pull asks for the issues and, with `withLinks`, the links changed since their own position in
// the same request: one call a pull, not two. With a cursor the pull asks only for issues updated at or after it; canceled ones come too, to map their stage.
export const FIELDS = `id identifier previousIdentifiers title description sortOrder priority createdAt updatedAt archivedAt state{name type} parent{identifier} project{name}
  labels{nodes{name}} children(first:1){nodes{id}} inverseRelations{nodes{type issue{identifier state{type}}}}`;
export const issuesQuery = (n, withLinks) => `query($filter:IssueFilter,$after:String${withLinks ? ',$lf:DateTimeOrDuration' : ''}){${withLinks
    ? 'links:attachments(first:100,filter:{updatedAt:{gte:$lf}}){pageInfo{hasNextPage endCursor} nodes{updatedAt issue{id}}} ' : ''}issues(first:${n},after:$after,orderBy:updatedAt,filter:$filter,includeArchived:true){
  pageInfo{hasNextPage endCursor} nodes{${FIELDS}
  attachments(first:50){nodes{url createdAt}}}}}`; // the role-record links (src/roles.mjs) come with each issue the pull reads
// A link added or edited does not move its issue's updatedAt: the links changed since their own position name the issues to read again.
export const LINKS = `query($filter:AttachmentFilter,$after:String){attachments(first:100,after:$after,filter:$filter){pageInfo{hasNextPage endCursor}
  nodes{updatedAt issue{id}}}}`;
