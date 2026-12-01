import { authenticator } from "otplib";
import { describe, expect, it } from "vitest";
import { DEVICE_SETTING, pinProblem } from "@/lib/auth/device";
import { accountHasPin, deviceLabel, devicePolicy, deviceStanding, revokeDevice, setAccountPin, trustDevice, verifyDevicePin } from "@/server/auth/device";
import { newTotpSecret, sealSecret } from "@/server/auth/totp";
import { prisma } from "@/server/db";
import { confirmSigningStepUp, signingStepUpFresh } from "@/server/stepup";
import { makeUser } from "@/server/test/users";

const DAY = 24 * 60 * 60 * 1000;

async function userWithAuthenticator() {
  const suffix = crypto.randomUUID().slice(0, 8);
  const user = await makeUser({ email: `device.${suffix}@usc.edu.ph`, firstName: "Ana", familyName: "Reyes" });
  const secret = newTotpSecret();
  await prisma.user.update({ where: { id: user.id }, data: { totpSecret: sealSecret(secret), totpEnabledAt: new Date() } });
  return { user, secret };
}

describe("PIN rules", () => {
  it("refuses short, repeated and running PINs", () => {
    expect(pinProblem("12345")).toMatch(/6 digits/);
    expect(pinProblem("1234a6")).toMatch(/6 digits/);
    expect(pinProblem("777777")).toMatch(/repeated/);
    expect(pinProblem("123456")).toMatch(/run/);
    expect(pinProblem("654321")).toMatch(/run/);
    expect(pinProblem("480215")).toBeNull();
  });

  it("names the browser and system", () => {
    expect(deviceLabel("Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/131.0 Mobile Safari/537.36")).toBe("Chrome on Android");
    expect(deviceLabel("Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1")).toBe("Safari on iPhone or iPad");
    expect(deviceLabel(null)).toBe("Browser on this device");
  });
});

describe("trusted devices", () => {
  it("trusts a device after a full check, then a PIN confirms on it until the trust is due", async () => {
    const { user, secret } = await userWithAuthenticator();

    // Authenticator code, and trust this browser with a PIN.
    const first = await confirmSigningStepUp({ userId: user.id, totp: authenticator.generate(secret), trust: { label: "Chrome on Android", pin: "480215" } });
    expect(first.method).toBe("TOTP");
    expect(first.deviceToken).toBeTruthy();
    const token = first.deviceToken!;
    expect(await deviceStanding(prisma, user.id, token)).toMatchObject({ trusted: true, hasPin: true, recheckDue: false });

    // Later on the same device: the PIN is enough, and is recorded as such.
    await prisma.signingStepUp.deleteMany({ where: { userId: user.id } });
    const second = await confirmSigningStepUp({ userId: user.id, pin: "480215", deviceToken: token });
    expect(second.method).toBe("PIN");
    expect(await signingStepUpFresh(user.id)).toBe(true);
    const row = await prisma.signingStepUp.findFirstOrThrow({ where: { userId: user.id } });
    expect(row).toMatchObject({ method: "PIN" });
    expect(row.deviceId).toBeTruthy();

    // A PIN without the device cookie, or on another person's device, is refused.
    await expect(confirmSigningStepUp({ userId: user.id, pin: "480215", deviceToken: null })).rejects.toMatchObject({ code: "STEP_UP_FAILED" });
    const other = await userWithAuthenticator();
    await expect(confirmSigningStepUp({ userId: other.user.id, pin: "480215", deviceToken: token })).rejects.toMatchObject({ code: "STEP_UP_FAILED" });

    // After the period, the PIN stops working until a full check renews the trust.
    const policy = await devicePolicy(prisma);
    const later = new Date(Date.now() + (policy.recheckDays + 1) * DAY);
    expect(await deviceStanding(prisma, user.id, token, later)).toMatchObject({ trusted: false, recheckDue: true });
    await expect(verifyDevicePin(prisma, { userId: user.id, token, pin: "480215", now: later })).rejects.toMatchObject({ code: "STEP_UP_FAILED" });
  });

  it("uses one account PIN on every trusted device, and on no other", async () => {
    const { user, secret } = await userWithAuthenticator();
    const phone = await confirmSigningStepUp({ userId: user.id, totp: authenticator.generate(secret), trust: { label: "Chrome on Android", pin: "480215" } });
    // A second device trusted later needs no new PIN: the account PIN works there too.
    const laptop = await confirmSigningStepUp({ userId: user.id, totp: authenticator.generate(secret), trust: { label: "Edge on Windows" } });
    expect(laptop.deviceToken).not.toBe(phone.deviceToken);
    await verifyDevicePin(prisma, { userId: user.id, token: phone.deviceToken, pin: "480215" });
    await verifyDevicePin(prisma, { userId: user.id, token: laptop.deviceToken, pin: "480215" });
    expect(await deviceStanding(prisma, user.id, laptop.deviceToken)).toMatchObject({ trusted: true, hasPin: true });

    // Changing the PIN changes it everywhere.
    await setAccountPin(prisma, { userId: user.id, pin: "730592" });
    await expect(verifyDevicePin(prisma, { userId: user.id, token: phone.deviceToken, pin: "480215" })).rejects.toMatchObject({ code: "STEP_UP_FAILED" });
    await verifyDevicePin(prisma, { userId: user.id, token: laptop.deviceToken, pin: "730592" });

    // A browser that is not trusted cannot use it.
    await expect(verifyDevicePin(prisma, { userId: user.id, token: null, pin: "730592" })).rejects.toMatchObject({ code: "STEP_UP_FAILED" });
  });

  it("clears the account PIN after five wrong tries in a row", async () => {
    const { user } = await userWithAuthenticator();
    const { token } = await trustDevice(prisma, { userId: user.id, token: null, label: "Firefox on Windows", pin: "480215" });
    const other = await trustDevice(prisma, { userId: user.id, token: null, label: "Safari on iPhone or iPad" });
    // A right PIN resets the count.
    for (let attempt = 1; attempt <= 4; attempt += 1) {
      await expect(verifyDevicePin(prisma, { userId: user.id, token, pin: "999990" })).rejects.toMatchObject({ code: "STEP_UP_FAILED" });
    }
    await verifyDevicePin(prisma, { userId: user.id, token, pin: "480215" });
    // Wrong tries on two devices count together.
    for (let attempt = 1; attempt <= 4; attempt += 1) {
      await expect(verifyDevicePin(prisma, { userId: user.id, token: attempt % 2 ? token : other.token, pin: "999990" })).rejects.toMatchObject({ code: "STEP_UP_FAILED" });
    }
    await expect(verifyDevicePin(prisma, { userId: user.id, token: other.token, pin: "999990" })).rejects.toMatchObject({ code: "PIN_LOCKED" });
    // The right PIN no longer works anywhere: it was cleared.
    await expect(verifyDevicePin(prisma, { userId: user.id, token, pin: "480215" })).rejects.toMatchObject({ code: "STEP_UP_FAILED" });
    expect(await accountHasPin(prisma, user.id)).toBe(false);
    expect(await deviceStanding(prisma, user.id, token)).toMatchObject({ trusted: true, hasPin: false });

    // A new PIN works again on the still-trusted devices.
    await setAccountPin(prisma, { userId: user.id, pin: "730592" });
    await verifyDevicePin(prisma, { userId: user.id, token: other.token, pin: "730592" });
  });

  it("stops trusting every device when an admin asks for a full check again, or when one is removed", async () => {
    const { user, secret } = await userWithAuthenticator();
    const { token, device } = await trustDevice(prisma, { userId: user.id, token: null, label: "Edge on Windows", pin: "480215" });
    const before = await prisma.setting.findUnique({ where: { key: DEVICE_SETTING.trustedAfter } });
    try {
      await prisma.setting.upsert({
        where: { key: DEVICE_SETTING.trustedAfter },
        create: { key: DEVICE_SETTING.trustedAfter, value: new Date(Date.now() + 1000).toISOString() },
        update: { value: new Date(Date.now() + 1000).toISOString() },
      });
      expect(await deviceStanding(prisma, user.id, token)).toMatchObject({ trusted: false, recheckDue: true });

      // A full check on the device renews it.
      await confirmSigningStepUp({
        userId: user.id,
        totp: authenticator.generate(secret),
        deviceToken: token,
        now: new Date(Date.now() + 2000),
      });
      expect(await deviceStanding(prisma, user.id, token, new Date(Date.now() + 3000))).toMatchObject({ trusted: true, hasPin: true });
    } finally {
      if (before) await prisma.setting.update({ where: { key: DEVICE_SETTING.trustedAfter }, data: { value: before.value ?? "" } });
      else await prisma.setting.delete({ where: { key: DEVICE_SETTING.trustedAfter } });
    }

    await revokeDevice(prisma, { userId: user.id, deviceId: device.id });
    expect(await deviceStanding(prisma, user.id, token)).toMatchObject({ trusted: false, recheckDue: false });
  });

  it("takes the period from the admin setting", async () => {
    const before = await prisma.setting.findUnique({ where: { key: DEVICE_SETTING.recheckDays } });
    try {
      await prisma.setting.upsert({ where: { key: DEVICE_SETTING.recheckDays }, create: { key: DEVICE_SETTING.recheckDays, value: 30 }, update: { value: 30 } });
      expect((await devicePolicy(prisma)).recheckDays).toBe(30);
      await prisma.setting.update({ where: { key: DEVICE_SETTING.recheckDays }, data: { value: "nonsense" } });
      expect((await devicePolicy(prisma)).recheckDays).toBe(90);
    } finally {
      if (before) await prisma.setting.update({ where: { key: DEVICE_SETTING.recheckDays }, data: { value: before.value ?? 90 } });
      else await prisma.setting.delete({ where: { key: DEVICE_SETTING.recheckDays } });
    }
  });
});
