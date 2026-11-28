/**
 * One sidebar project per repository across servers. A git project's ID is the hash of its normalized origin URL, so
 * the same repository on a laptop and on a federated peer shares an ID even though their paths differ. Projects with
 * the `global` ID (no remote or root commit) cannot be told apart and stay one per server and directory.
 *
 * The first member is the primary: the client's own server when it has the project, else the first server listed.
 * Its key is the project's existing single-server key, so sections, order and collapse state carry over unchanged.
 */
export function mergeSidebarProjects<T extends { key: string; project: { id: string } }>(
  members: readonly T[],
  primary: (member: T) => boolean,
) {
  const groups = Map.groupBy(members, (member) =>
    member.project.id === "global" ? `path:${member.key}` : `id:${member.project.id}`,
  )

  return [...groups.values()].map((group) => {
    const ordered = group.toSorted((a, b) => Number(primary(b)) - Number(primary(a)))

    return { key: ordered[0]!.key, members: ordered }
  })
}
