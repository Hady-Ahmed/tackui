import { beforeEach, describe, expect, it, vi } from "vitest";

const { getUser, getFile, getObject } = vi.hoisted(() => ({
  getUser: vi.fn(), getFile: vi.fn(), getObject: vi.fn(),
}));
vi.mock("@/lib/auth/context", () => ({ getRequestUser: getUser }));
vi.mock("@/lib/attachments/store", () => ({ getAttachmentForRead: getFile }));
vi.mock("@/lib/storage/client", () => ({ getObject }));
vi.mock("@/lib/ratelimit/middleware", () => ({ checkUserLimit: () => null }));

import { GET } from "./route";

const id = "afa17ef7-d013-47b9-bfa0-ea2ec9dab02a";
const request = (search = "") => GET(new Request("http://localhost/api/chat-attachments/" + id + search), { params: Promise.resolve({ id }) });

beforeEach(() => {
  vi.resetAllMocks();
  getUser.mockResolvedValue({ id: "user-1", orgId: "org-1" });
  getFile.mockResolvedValue({ id, name: "notes.pdf", mime: "application/pdf", size: 7, storage_key: "secret-key" });
  getObject.mockResolvedValue({ body: new Response("content").body });
});

describe("download chat attachments", () => {
  it("downloads documents as attachments after a scoped lookup", async () => {
    const response = await request();
    expect(response.status).toBe(200);
    expect(response.headers.get("content-disposition")).toMatch(/^attachment/);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(getFile).toHaveBeenCalledWith({ id: "user-1", orgId: "org-1" }, id);
    expect(await response.text()).toBe("content");
  });

  it("serves images inline and downloads them by filename when requested", async () => {
    const image = { id, name: "release chart.png", mime: "image/png", size: 7, storage_key: "image-key" };
    getFile.mockResolvedValue(image);
    getObject.mockImplementation(async () => ({ body: new Response("content").body }));
    const preview = await request();
    const download = await request("?download=1");
    expect(preview.headers.get("content-disposition")).toBe("inline; filename*=UTF-8''release%20chart.png");
    expect(download.headers.get("content-disposition")).toBe("attachment; filename*=UTF-8''release%20chart.png");
    expect(download.headers.get("content-type")).toBe("image/png");
    expect(download.headers.get("cache-control")).toBe("private, no-store");
    expect(await preview.text()).toBe(await download.text());
  });

  it("does not read objects for absent or inaccessible files", async () => {
    getFile.mockResolvedValue(undefined);
    expect((await request("?download=1")).status).toBe(404);
    expect(getObject).not.toHaveBeenCalled();
  });

  it("does not check ownership before authentication", async () => {
    getUser.mockResolvedValue(null);
    expect((await request()).status).toBe(401);
    expect(getFile).not.toHaveBeenCalled();
  });
});
