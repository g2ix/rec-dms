import { describe, expect, it } from "vitest";
import { deviceCookieName, deviceTokenIn } from "@/server/auth/stepup-request";

function jar(values: Record<string, string>) {
  return { get: (name: string) => (name in values ? { value: values[name]! } : undefined) };
}

describe("trusted-device cookie", () => {
  it("gives each account its own cookie, so two accounts in one browser keep their trust", () => {
    expect(deviceCookieName("user-a")).not.toBe(deviceCookieName("user-b"));
    const cookies = jar({ [deviceCookieName("user-a")]: "token-a", [deviceCookieName("user-b")]: "token-b" });
    expect(deviceTokenIn(cookies, "user-a")).toBe("token-a");
    expect(deviceTokenIn(cookies, "user-b")).toBe("token-b");
  });

  it("does not put the user id in the cookie name", () => {
    expect(deviceCookieName("user-a")).not.toContain("user-a");
    expect(deviceCookieName("user-a")).toMatch(/^recdms_device_[0-9a-f]{16}$/);
  });

  it("falls back to the legacy shared cookie until the account has its own", () => {
    expect(deviceTokenIn(jar({ recdms_device: "old" }), "user-a")).toBe("old");
    expect(deviceTokenIn(jar({ recdms_device: "old", [deviceCookieName("user-a")]: "new" }), "user-a")).toBe("new");
    expect(deviceTokenIn(jar({}), "user-a")).toBeNull();
  });
});
