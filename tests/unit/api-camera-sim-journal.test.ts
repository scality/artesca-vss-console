/**
 * Who may read GET /api/camera-sim/journal. The SSE factory is mocked, so no
 * SSH connection is ever opened.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

const { mockAuth, mockKiosk, mockSse } = vi.hoisted(() => ({
  mockAuth: vi.fn(),
  mockKiosk: { value: undefined as string | undefined },
  mockSse: vi.fn(),
}));
vi.mock("@/lib/auth", () => ({ auth: mockAuth }));
vi.mock("@/lib/streams/sse", () => ({ createSseResponse: mockSse }));
// The real rejectIfKiosk runs, on this cookie.
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: (n: string) => (n === "kiosk" && mockKiosk.value ? { name: n, value: mockKiosk.value } : undefined) }),
}));

import { GET } from "@/app/api/camera-sim/journal/route";

const get = () => GET(new NextRequest("http://x/api/camera-sim/journal"));

beforeEach(() => {
  mockAuth.mockReset().mockResolvedValue({ user: { name: "op" } });
  mockSse.mockReset().mockReturnValue(new Response(null, { status: 200 }));
  mockKiosk.value = undefined;
});

describe("GET /api/camera-sim/journal", () => {
  it("streams to a session outside kiosk mode", async () => {
    expect((await get()).status).toBe(200);
    expect(mockSse).toHaveBeenCalledOnce();
  });
  it("401 without a session, and no stream is opened", async () => {
    mockAuth.mockResolvedValue(null);
    expect((await get()).status).toBe(401);
    expect(mockSse).not.toHaveBeenCalled();
  });
  it("403 in kiosk mode with the reason, and no stream is opened", async () => {
    mockKiosk.value = "1";
    const res = await get();
    expect(res.status).toBe(403);
    expect((await res.json()).error).toContain("kiosk mode, which hides the logs");
    expect(mockSse).not.toHaveBeenCalled();
  });
});
