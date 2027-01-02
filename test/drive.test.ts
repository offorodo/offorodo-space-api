import { afterEach, describe, expect, it, vi } from "vitest";
import { driveRoutes, parseListing, safe } from "../src/drive";

const session = (role: string) => ({ user_id: "u1", role, csrf_hash: null });
const env = (row: object | null): any => ({ KOOFR_USER: "u", KOOFR_APP_PASSWORD: "p", DB: { prepare: () => ({ bind: () => ({ first: async () => row }) }) } });
const call = (path: string, row: object | null, method = "GET") => {
  const url = new URL(`https://x.test/api/v1/drive?path=${encodeURIComponent(path)}`);
  return driveRoutes(new Request(url, { method, headers: { cookie: "__Host-os_session=abc" } }), env(row), url);
};
afterEach(() => vi.unstubAllGlobals());

describe("Drive", () => {
  it("refuses paths that step outside the two folders", () => {
    for (const bad of ["library/a", "Drive/../library", "Drive//a", "Drive/.", "Drive/a\\b", "backups", ""]) expect(safe(bad)).toBeNull();
    expect(safe("Drive/My photos/50% off #1.jpg")).toBe("Drive/My photos/50% off #1.jpg");
  });
  it("reads a WebDAV listing without the folder itself", () => {
    const xml = `<D:multistatus xmlns:D="DAV:">
      <D:response><D:href>/dav/Koofr/Offorodo/Drive/</D:href><D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop></D:propstat></D:response>
      <D:response><D:href>/dav/Koofr/Offorodo/Drive/Trips%20%26%20more/</D:href><D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop></D:propstat></D:response>
      <D:response><D:href>/dav/Koofr/Offorodo/Drive/a.PDF</D:href><D:propstat><D:prop><D:resourcetype/><D:getcontentlength>12</D:getcontentlength><D:getlastmodified>Sat, 02 Jan 2027 07:00:00 GMT</D:getlastmodified></D:prop></D:propstat></D:response>
    </D:multistatus>`;
    expect(parseListing(xml, "Drive")).toEqual([
      { name: "Trips & more", dir: true, size: 0, modified: null, mime: "" },
      { name: "a.PDF", dir: false, size: 12, modified: "2027-01-02T07:00:00.000Z", mime: "application/pdf" },
    ]);
  });
  it("is closed to visitors and guests without asking Koofr", async () => {
    const fetched = vi.fn(); vi.stubGlobal("fetch", fetched);
    expect((await call("Drive", null))!.status).toBe(401);
    expect((await call("Drive", session("member")))!.status).toBe(403);
    expect((await call("Drive/a", session("owner"), "DELETE"))!.status).toBeGreaterThanOrEqual(400);
    expect(fetched).not.toHaveBeenCalled();
  });
});
