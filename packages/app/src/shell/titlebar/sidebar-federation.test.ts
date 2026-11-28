import { describe, expect, test } from "bun:test"
import { mergeSidebarProjects } from "./sidebar-federation"
import { sidebarProjectKey } from "./project-sections"

const member = (server: string, id: string, worktree: string) => ({
  server,
  key: sidebarProjectKey(server, worktree),
  project: { id, worktree },
})

describe("mergeSidebarProjects", () => {
  test("merges one repository across machines whatever its path, led by the client's own server", () => {
    const peer = member("http://home/api/experimental/federation/proxy/lab-02", "repo", "/home/me/repo")
    const own = member("sidecar", "repo", "/Users/me/repo")

    const merged = mergeSidebarProjects([peer, own], (item) => item.server === "sidecar")

    expect(merged).toEqual([{ key: own.key, members: [own, peer] }])
  })

  test("keeps projects without a shared identity apart", () => {
    const first = member("sidecar", "global", "/Users/me/notes")
    const second = member("http://home/api/experimental/federation/proxy/lab-02", "global", "/home/me/notes")
    const other = member("sidecar", "other", "/Users/me/other")

    const merged = mergeSidebarProjects([first, second, other], () => false)

    expect(merged.map((group) => group.members)).toEqual([[first], [second], [other]])
  })
})
